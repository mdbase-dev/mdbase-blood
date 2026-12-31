// v3 is used only for a path alternating between a file and a directory.
// Every affected directory moves as an empty inode. Subdirectories get
// separate pins so a rollback can return the original modes and identity.
import {lstatSync,mkdirSync,readdirSync,renameSync,rmdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {stat,conflict} from './files.mjs';

const invalid=()=>new Error('Unsafe or incomplete transaction: invalid directory plan');
const identity=path=>{
  const info=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(info&&!info.isDirectory())throw conflict(path);
  return info?String(info.dev)+':'+info.ino:undefined;
};
const parked=(dir,i)=>join(dir,i+'.dir');
const up=name=>name.includes('/')?dirname(name):'';

// Only file paths in the manifest can authorize a directory change.
// The empty directory at an added file's own name may be left over
// from a previous transaction that deleted its last child.
function shape(entries,oldDirectory){
  const removed=new Set(),added=new Set(),paths=new Map();
  for(const {name,original,next} of entries){
    if(original&&!next)removed.add(name);
    if(!original&&next)added.add(name);
  }
  function collect(files,opposite,original){
    for(const name of files){
      let at=up(name);
      while(at&&!opposite.has(at))at=up(at);
      if(at){
        paths.set(at,original);
        for(let p=up(name);p!==at;p=up(p))paths.set(p,original);
      }else if(!original&&oldDirectory(name))paths.set(name,true);
      if(paths.size>100000)throw invalid();
    }
  }
  collect(removed,added,true);
  collect(added,removed,false);
  return {paths,removed};
}

// Normal path checks still apply above a swap. Underneath it a parent
// may temporarily be the old file, or the newly installed one.
function visible(root,name,layout){
  let base=root,prefix='';
  for(const part of name.split('/').slice(0,-1)){
    base=join(base,part);
    prefix=prefix?prefix+'/'+part:part;
    const info=stat(base);
    if(!info||info.isFile()&&layout.paths.has(prefix))return;
    if(!info.isDirectory()||stat(join(base,'mdbase.yaml')))throw conflict(name);
  }
  return stat(join(root,name));
}
export function visibleFile(root,name,layout){
  const info=visible(root,name,layout);
  if(info?.isDirectory()&&layout.paths.has(name))return;
  return info;
}

export function stageLayout(root,staging,entries,parents){
  const {paths,removed}=shape(entries,name=>parents(root,name)&&stat(join(root,name))?.isDirectory());
  if(!paths.size)return;
  const rows=[...paths].map(([name,original])=>({name,original}));
  rows.sort((a,b)=>a.original!==b.original?(a.original?-1:1)
    :(a.original?-1:1)*(a.name.length-b.name.length));
  for(const [i,row] of rows.entries()){
    const {name,original}=row;
    const path=original?join(root,name):parked(staging,i);
    if(original){
      if(!parents(root,name)||!stat(path)?.isDirectory())throw conflict(name);
      for(const part of readdirSync(path)){
        const child=name+'/'+part;
        if(!removed.has(child)&&!paths.get(child))throw conflict(child);
      }
    }else mkdirSync(path,{mode:0o700});
    row.identity=identity(path);
    if(!row.identity)throw conflict(name);
  }
  return {rows,paths};
}

export function readLayout(entries,rows,allowed){
  if(!Array.isArray(rows)||!rows.length||rows.length>100000)throw invalid();
  const indexes=new Map();
  for(const [i,row] of rows.entries()){
    if(typeof row?.name!=='string'||typeof row.original!=='boolean'||typeof row.identity!=='string'||
       !/^[0-9]+:[0-9]+$/.test(row.identity)||indexes.has(row.name))throw invalid();
    indexes.set(row.name,i);
    allowed.add(i+'.dir');
  }
  const {paths}=shape(entries,name=>indexes.has(name));
  if(paths.size!==rows.length)throw invalid();
  for(const [i,{name,original}] of rows.entries()){
    if(paths.get(name)!==original)throw invalid();
    const parent=indexes.get(up(name));
    if(parent!==undefined&&((parent<i)===original||rows[parent].original!==original))throw invalid();
  }
  return {rows,paths};
}

function position(root,dir,layout,i){
  const row=layout.rows[i],{name}=row;
  const pin=identity(parked(dir,i));
  const current=visible(root,name,layout);
  const live=current?.isDirectory()?identity(join(root,name)):undefined;
  if(pin&&live||pin&&pin!==row.identity||live&&live!==row.identity)throw conflict(name);
  return live?'live':pin?'parked':'absent';
}

export function inspectLayout(root,dir,layout,committed,entries){
  if(!layout)return;
  const additions=new Set(entries.filter(e=>!e.original&&e.next).map(e=>e.name));
  for(const [i,row] of layout.rows.entries()){
    const at=position(root,dir,layout,i);
    // Check for outside files before claiming recovery or unlinking
    // anything. A live recovery claim would block another host's retry.
    if(at==='parked'&&readdirSync(parked(dir,i)).length)throw conflict(row.name);
    if(!committed&&!row.original&&at==='live'){
      for(const part of readdirSync(join(root,row.name))){
        const path=row.name+'/'+part;
        if(!additions.has(path)&&layout.paths.get(path)!==false)throw conflict(path);
      }
    }
    // Cleanup may already have dropped some empty, unused pins.
    if(committed?(row.original?at==='live':at!=='live'):(row.original&&at==='absent'))throw conflict(row.name);
  }
}

export function moveDirectories(root,dir,layout,undo,parents,syncDir){
  if(!layout)return;
  const {rows}=layout;
  for(let n=0;n<rows.length;n++){
    const i=undo?rows.length-1-n:n;
    const {name,original,identity:expected}=rows[i];
    const park=original!==undo;
    const at=position(root,dir,layout,i);
    if(undo&&(park?at!=='live':at==='live'))continue;
    if(at!==(park?'live':'parked')||!parents(root,name))throw conflict(name);
    const live=join(root,name),pin=parked(dir,i);
    const [from,to]=park?[live,pin]:[pin,live];
    if(stat(to)||readdirSync(from).length)throw conflict(name);
    renameSync(from,to);
    syncDir(dir);
    syncDir(dirname(live));
    if(identity(to)!==expected||readdirSync(to).length)throw conflict(name);
  }
}

export function releaseDirectories(dir,layout,committed){
  if(!layout)return;
  for(const [i,row] of layout.rows.entries()){
    const path=parked(dir,i);
    const id=identity(path);
    if(!id)continue;
    if(row.original!==committed||id!==row.identity)throw conflict(row.name);
    // Never recursively remove anything brought in from the working tree.
    rmdirSync(path);
  }
}
