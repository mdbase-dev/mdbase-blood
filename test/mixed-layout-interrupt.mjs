// Interrupt checkouts that turn files into directories and directories into
// files. Each trial kills a real process after one filesystem transition,
// then kills the other host's recovery as soon as it has settled, so the
// restored or committed folder is seen before any retry replaces it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import * as fs from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkout,write} from './standalone-checkout.mjs';
import {loadEngine,recoverDirectory} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {SQLiteFileStore,StoredReplicaLog} from 'mdbase-blood/replica-store';

const engine=await loadEngine('wasm');
const probe=process.env.MDBASE_PEER_PROBE||'build/host-probe';
const child=fileURLToPath(new URL('./mixed-layout-child.mjs',import.meta.url));
const txn='.mdbase-blood-txn';
const has=(root,path)=>fs.existsSync(join(root,path));
const put=(root,path,value,mode)=>{
  const file=join(root,path);
  fs.mkdirSync(dirname(file),{recursive:true});
  fs.writeFileSync(file,value);
  if(mode!==undefined)fs.chmodSync(file,mode);
};
const bin=(...bytes)=>Buffer.from([0,255,...bytes]);

// Tracked content before and after, as [value, mode on the receiving side].
// Solo.bin moves onto the name of a removed directory and keeps its mode.
const solo=bin(1,13,10),grown=bin(2,0),kept=bin(3);
const common={'Start.md':['Start\n',0o644],'nest/keep.bin':[kept,0o604]};
const up={'nest/up':[bin(4,4),0o620]};
const down={'Solo.bin':[solo,0o664],'nest/down/raw.bin':[bin(5),0o640],
  'nest/down/note.md':['Old note\n',0o644],'nest/down/deep/more.bin':[bin(6,6,6),0o606]};
const upNext={'nest/up/deep/raw.bin':[grown,0o600],'nest/up/note.md':['New note\n',0o600]};
const downNext={'nest/down':[solo,0o664]};
const start={...common,'Start.md':['Changed\n',0o644]};
const layouts={
  both:{before:{...common,...up,...down},after:{...start,...upNext,...downNext},
    old:['nest/down','nest/down/deep'],fresh:['nest/up','nest/up/deep']},
  expand:{before:{...common,...up},after:{...start,...upNext},old:[],fresh:['nest/up','nest/up/deep']},
  collapse:{before:{...common,...down},after:{...start,...downNext},old:['nest/down','nest/down/deep'],fresh:[]},
  // An ordinary new folder still uses the version 2 journal.
  plain:{before:common,after:{...start,'nest/new/deep/raw.bin':[grown,0o600]},old:[],fresh:[]},
};
const directoryModes={nest:0o751,'nest/down':0o750,'nest/down/deep':0o711};
// Never logged, so every state must leave these alone.
const unrelated={'.env':['private',0o600],'nest/.private':['also private',0o640],
  'nest/node_modules/fixture.js':['untracked',0o644]};

// Include identities: a rollback returns the same files and directories,
// not copies. Journal directories have names starting with .mdbase.
function tree(root,journal=false){
  const out={};
  const visit=path=>{
    const info=fs.lstatSync(join(root,path),{bigint:true});
    const row={mode:(Number(info.mode)&0o777).toString(8),id:info.dev+':'+info.ino};
    out[path||'.']=row;
    if(info.isDirectory()){
      row.type='directory';
      for(const name of fs.readdirSync(join(root,path)).sort()){
        if(!path&&(journal?name==='.mdbase':name.startsWith('.mdbase')))continue;
        visit(path?path+'/'+name:name);
      }
    }else{
      assert.equal(info.isFile(),true,path);
      Object.assign(row,{type:'file',links:Number(info.nlink),data:fs.readFileSync(join(root,path)).toString('hex')});
    }
  };
  visit('');
  return out;
}
const shape=rows=>Object.fromEntries(Object.entries(rows).sort(([a],[b])=>a<b?-1:1).map(([path,{id:_,...row}])=>[path,row]));

const hosts={
  standalone:{
    sync:async(root,options)=>write(root,'sync',options),
    recover:async root=>write(root,'recover'),
    view:async root=>checkout(root,'view'),
    inspect:root=>checkout(root,'status'),
    spawn:(root,cut,action,options)=>spawnSync(probe,
      ['checkout',action,root,...(action==='sync'?[JSON.stringify(options)]:[]),'--apply'],
      {env:{...process.env,MDBASE_TEST_KILL_AFTER:cut},encoding:'utf8',timeout:60000}),
  },
  wasm:{
    async sync(root,options){
      const folder=ReplicaFolder.open(engine,root);
      try{
        const log=StoredReplicaLog.open(engine,options.log);
        try{
          const sharedFiles=new SQLiteFileStore(options.shared_files);
          try{return await folder.sync(log,{sharedFiles});}finally{sharedFiles.close();}
        }finally{log.close();}
      }finally{folder.close();}
    },
    recover:async root=>ReplicaFolder.open(engine,root).close(),
    async view(root){
      const folder=ReplicaFolder.open(engine,root);
      try{return folder.view();}finally{folder.close();}
    },
    inspect:root=>ReplicaFolder.inspect(engine,root),
    spawn:(root,cut,action,options)=>spawnSync(process.execPath,
      ['--no-warnings',child,root,cut,action,JSON.stringify(options)],{encoding:'utf8',timeout:60000}),
  },
};

// Camp has made every change. Desk has the previous files, distinct modes and
// some private data, and the next sync there is the one to interrupt.
function workspace(t,name){
  const layout=layouts[name];
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','mixed-layout-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const a=join(home,'camp'),b=join(home,'desk');
  const options={log:join(home,'history.db'),shared_files:join(home,'history.files')};
  for(const [path,[value]] of Object.entries(layout.before))put(a,path,value);
  write(a,'init',{device:'camp',collection:'Hike',attachments:true});
  write(a,'sync',{...options,create:true});
  write(b,'join',{device:'desk',attachments:true,...options});
  for(const [path,[value,mode]] of Object.entries({...layout.before,...unrelated}))put(b,path,value,mode);
  for(const [path,mode] of Object.entries(directoryModes))if(has(b,path))fs.chmodSync(join(b,path),mode);

  // Capture removals on their own, so that only Solo.bin counts as moved.
  const moved=Object.hasOwn(layout.before,'Solo.bin');
  for(const path of Object.keys(layout.before))
    if(path!=='Solo.bin'&&!Object.hasOwn(layout.after,path))fs.unlinkSync(join(a,path));
  write(a,'capture');
  for(const path of [...layout.old].reverse())fs.rmdirSync(join(a,path));
  if(moved)fs.renameSync(join(a,'Solo.bin'),join(a,'nest/down'));
  for(const [path,[value]] of Object.entries(layout.after))if(path!=='nest/down')put(a,path,value);
  const head=write(a,'sync',options).head;
  return {a,b,options,head,layout,before:tree(b)};
}
function expected({layout,before}){
  const file=([value,mode])=>({mode:mode.toString(8),type:'file',links:1,data:Buffer.from(value).toString('hex')});
  const rows={'.':before['.']};
  for(const [path,content] of Object.entries({...layout.after,...unrelated})){
    rows[path]=file(content);
    for(let at=dirname(path);at!=='.';at=dirname(at))
      rows[at]={mode:(before[at]?.type==='directory'?before[at].mode:'700'),type:'directory'};
  }
  return shape(rows);
}
const untouched=['nest','nest/keep.bin','nest/node_modules',...Object.keys(unrelated)];
function sameUntouched(ctx,label){
  const now=tree(ctx.b);
  for(const path of untouched)assert.deepEqual(now[path],ctx.before[path],label+' '+path);
}
function kill(ctx,name,cut,action='sync'){
  const result=hosts[name].spawn(ctx.b,cut,action,ctx.options);
  assert.ifError(result.error);
  assert.equal(result.signal,'SIGKILL',[name,action,cut,result.status,result.stderr,result.stdout].join(' '));
}
// Neither host's reader may present or repair a half-changed folder.
function unreadable(ctx,label){
  const before=tree(ctx.b,true);
  for(const name of Object.keys(hosts))
    assert.throws(()=>hosts[name].inspect(ctx.b),{code:'recovery_required'},label+' '+name);
  assert.deepEqual(tree(ctx.b,true),before,label);
  sameUntouched(ctx,label);
}
const finished=new Set(['committed','release-new','retired']);
// Recover on `name`, stopping it before it can retry the installation.
function recoverTo(ctx,name,installed,label){
  kill(ctx,name,'checkpoint','recover');
  assert.equal(has(ctx.b,txn),false,label);
  if(installed){
    assert.deepEqual(shape(tree(ctx.b)),expected(ctx),label);
    sameUntouched(ctx,label);
  }else assert.deepEqual(tree(ctx.b),ctx.before,label);
}
async function finish(ctx,name,label){
  const result=await hosts[name].sync(ctx.b,ctx.options);
  assert.deepEqual([result.head,result.pending,result.held],[ctx.head,0,[]],label);
  assert.deepEqual(shape(tree(ctx.b)),expected(ctx),label);
  sameUntouched(ctx,label);
  for(const host of Object.keys(hosts)){
    const view=await hosts[host].view(ctx.b);
    assert.deepEqual([view.dirty,view.held,view.missing],[[],[],[]],label);
    assert.deepEqual((await hosts[host].sync(ctx.b,ctx.options)).written,[],label);
  }
  // Recovery must not turn into an edit for everyone else.
  assert.deepEqual(write(ctx.a,'sync',ctx.options).head,ctx.head,label);
  assert.equal(has(ctx.b,txn),false,label);
}

// Read indexes from a published journal instead of assuming an array order.
function journal(ctx){
  const {b,layout}=ctx;
  const manifest=JSON.parse(fs.readFileSync(join(b,txn,'manifest.json'),'utf8'));
  if(!layout.old.length&&!layout.fresh.length){
    assert.equal(manifest.version,2);
    assert.equal(Object.hasOwn(manifest,'directories'),false);
    return manifest;
  }
  assert.equal(manifest.version,3);
  const named=original=>manifest.directories.filter(row=>row.original===original).map(row=>row.name).sort();
  assert.deepEqual(named(true),layout.old);
  assert.deepEqual(named(false),layout.fresh);
  assert.equal(manifest.directories.length,layout.old.length+layout.fresh.length);
  for(const [index,row] of manifest.directories.entries()){
    assert.deepEqual(Object.keys(row).sort(),['identity','name','original']);
    const pin=join(b,txn,index+'.dir');
    // Published but not started: old directories are live, new ones pinned.
    assert.equal(fs.existsSync(pin),!row.original,row.name);
    const {dev,ino}=fs.lstatSync(row.original?join(b,row.name):pin,{bigint:true});
    assert.equal(row.identity,dev+':'+ino,row.name);
  }
  return manifest;
}
function published(t,name,layout='both'){
  const ctx=workspace(t,layout);
  kill(ctx,name,'published');
  return {ctx,manifest:journal(ctx)};
}
const indexes=(rows,keep)=>rows.flatMap((row,index)=>keep(row)?[index]:[]);
const steps=(verb,list)=>list.map(index=>verb+'-'+index);
const directoryIndex=(manifest,name)=>manifest.directories.findIndex(entry=>entry.name===name);
function points({entries,directories}){
  const backed=indexes(entries,row=>row.original),installed=indexes(entries,row=>row.next);
  const old=indexes(directories,row=>row.original),fresh=indexes(directories,row=>!row.original);
  return {
    last:'install-'+installed.at(-1),
    forward:['projecting','published',...steps('backup',backed),...steps('park',old),...steps('place',fresh),
      ...steps('install',installed),'committed','release-new','retired'],
    // A rollback parks the new directories and places the old ones.
    rollback:['recovery-claimed','recovery-unlink',...steps('park',fresh),...steps('place',old),
      ...steps('restore',backed),'release-old','retired'],
    complete:['recovery-claimed','release-new','retired'],
  };
}
// Find data wherever it ended up, including inside a retained journal.
const locate=(root,text)=>Object.entries(tree(root,true))
  .filter(([,row])=>row.data===Buffer.from(text).toString('hex')).map(([path])=>path);

for(const [near,far] of [['standalone','wasm'],['wasm','standalone']]){
  for(const layout of Object.keys(layouts)){
    test(near+' publishes a portable journal for the '+layout+' layout and '+far+' undoes it',async t=>{
      const {ctx,manifest}=published(t,near,layout);
      const preview=recoverDirectory(engine,ctx.b);
      const native=spawnSync('build/mdbase',['-C',ctx.b,'recover'],{encoding:'utf8',timeout:30000});
      assert.equal(native.status,0,native.stderr);
      assert.deepEqual(JSON.parse(native.stdout),preview);
      assert.deepEqual(preview.directories,manifest.directories);
      unreadable(ctx,layout);
      recoverTo(ctx,far,false,layout);
      await finish(ctx,near,layout);
    });
  }

  test(near+' refuses a substituted empty directory even if its name and mode match',async t=>{
    const {ctx,manifest}=published(t,near);
    const pin=join(ctx.b,txn,directoryIndex(manifest,'nest/up')+'.dir');
    const aside=join(ctx.b,'.old-pin');
    fs.renameSync(pin,aside);
    fs.mkdirSync(pin,{mode:0o700});
    const before=tree(ctx.b,true);
    for(const name of [near,far]){
      await assert.rejects(hosts[name].recover(ctx.b));
      assert.deepEqual(tree(ctx.b,true),before);
    }
    fs.rmdirSync(pin);
    fs.renameSync(aside,pin);
    recoverTo(ctx,far,false,'directory substitution');
    await finish(ctx,near,'restored');
  });

  test(near+' interrupted at each layout step recovers on '+far,{timeout:600000},async t=>{
    const {forward}=points(published(t,near).manifest);
    for(const cut of forward)await t.test(cut,async t=>{
      const ctx=workspace(t,'both');
      kill(ctx,near,cut);
      unreadable(ctx,cut);
      recoverTo(ctx,far,finished.has(cut),cut);
      await finish(ctx,near,cut);
    });
    t.diagnostic(forward.length+' interrupted installations');
  });

  test(near+' interrupted while recovering a layout change is recovered on '+far,{timeout:600000},async t=>{
    const {last,rollback,complete}=points(published(t,near).manifest);
    for(const [stopped,cuts] of [[last,rollback],['committed',complete]]){
      for(const cut of cuts)await t.test(stopped+' then '+cut,async t=>{
        const ctx=workspace(t,'both');
        kill(ctx,far,stopped);
        kill(ctx,near,cut,'recover');
        unreadable(ctx,cut);
        recoverTo(ctx,far,finished.has(stopped),cut);
        await finish(ctx,near,cut);
      });
    }
    t.diagnostic(rollback.length+complete.length+' interrupted recoveries');
  });

  test(near+' keeps a private file saved in a new directory before the commit',async t=>{
    const {last}=points(published(t,near).manifest);
    const ctx=workspace(t,'both'),{b}=ctx,path='nest/up/.draft';
    kill(ctx,near,last);
    put(b,path,'unsaved work');
    // The old file needs this name back, so only the person can decide.
    for(const name of [far,near]){
      await assert.rejects(hosts[name].recover(b));
      assert.equal(has(b,txn),true);
      assert.deepEqual(locate(b,'unsaved work'),[path]);
    }
    fs.unlinkSync(join(b,path));
    recoverTo(ctx,far,false,path);
    await finish(ctx,near,path);
  });

  test(near+' keeps a private file saved in a new directory after the commit',async t=>{
    const ctx=workspace(t,'both'),{b}=ctx,path='nest/up/.draft';
    kill(ctx,near,'committed');
    put(b,path,'unsaved work');
    await hosts[far].recover(b);
    assert.deepEqual(locate(b,'unsaved work'),[path]);
    fs.unlinkSync(join(b,path));
    await finish(ctx,near,path);
  });

  test(near+' restores an emptied directory along with a private file saved there',async t=>{
    const {manifest}=published(t,near);
    const ctx=workspace(t,'both'),{b}=ctx,path='nest/down/.draft';
    kill(ctx,near,'backup-'+manifest.entries.findLastIndex(entry=>entry.name.startsWith('nest/down/')));
    put(b,path,'unsaved work',0o640);
    ctx.before=tree(b);
    // Everything else must return to its place around the new file.
    kill(ctx,far,'checkpoint','recover');
    const restored=tree(b);
    assert.deepEqual(restored[path],ctx.before[path]);
    fs.renameSync(join(b,path),join(b,'.draft'));
    for(const [name,[value,mode]] of Object.entries(ctx.layout.before)){
      assert.equal(restored[name]?.data,Buffer.from(value).toString('hex'),name);
      assert.equal(restored[name].mode,mode.toString(8),name);
    }
    for(const name of ctx.layout.old)assert.deepEqual(restored[name],ctx.before[name],name);
    fs.renameSync(join(b,'.draft'),join(b,path));
    for(const name of [near,far]){
      await assert.rejects(hosts[name].sync(b,ctx.options));
      assert.deepEqual(tree(b),restored);
      assert.equal(has(b,txn),false);
    }
    fs.unlinkSync(join(b,path));
    await finish(ctx,near,path);
  });

  test(near+' never discards a file saved through a handle on a parked directory',async t=>{
    const {manifest}=published(t,near);
    const ctx=workspace(t,'both'),{b}=ctx;
    const index=directoryIndex(manifest,'nest/down');
    kill(ctx,near,'park-'+index);
    put(b,txn+'/'+index+'.dir/.draft','unsaved work');
    // Restoring the directory or refusing to continue are both safe.
    try{await hosts[far].recover(b);}catch(error){assert.ok(error instanceof Error);}
    assert.equal(locate(b,'unsaved work').length,1);
  });

  test(near+' never discards an outside save in a parked directory during committed cleanup',async t=>{
    const {manifest}=published(t,near);
    const ctx=workspace(t,'both'),{b}=ctx;
    const index=directoryIndex(manifest,'nest/down');
    kill(ctx,near,'committed');
    const saved=txn+'/'+index+'.dir/.draft';
    put(b,saved,'unsaved work');
    const before=tree(b,true);
    for(const name of [far,near]){
      await assert.rejects(hosts[name].recover(b));
      assert.deepEqual(tree(b,true),before);
      assert.deepEqual(locate(b,'unsaved work'),[saved]);
    }
    fs.renameSync(join(b,saved),join(b,'.rescued'));
    await hosts[far].recover(b);
    assert.deepEqual(locate(b,'unsaved work'),['.rescued']);
    fs.unlinkSync(join(b,'.rescued'));
    await finish(ctx,near,'after rescue');
  });

  test(near+' does not replace a new file that took the name of a parked directory',async t=>{
    const {manifest}=published(t,near);
    const ctx=workspace(t,'both'),{b}=ctx;
    kill(ctx,near,'park-'+directoryIndex(manifest,'nest/down'));
    assert.equal(has(b,'nest/down'),false);
    put(b,'nest/down','unsaved work');
    for(const name of [far,near]){
      await assert.rejects(hosts[name].recover(b));
      assert.deepEqual(locate(b,'unsaved work'),['nest/down']);
      assert.equal(has(b,txn),true);
    }
    fs.unlinkSync(join(b,'nest/down'));
    recoverTo(ctx,far,false,'obstructed');
    await finish(ctx,near,'obstructed');
  });
}
