// A repair copies immutable objects only. The log and source checkout are
// opened for inspection, even when applying. Never fall back to reading a
// working file from disk. It might contain newer, unsubmitted edits.
import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {parse} from './engine.mjs';
import {ReplicaError} from './replica.mjs';
import {storedReader} from './replica-store.mjs';
import {repairTransaction,SQLiteFileStore} from './stored-files.mjs';
import {createDatabase,pathFor,sharedPath} from './peer-paths.mjs';

const fail=code=>{throw new ReplicaError({code});};
const count=rows=>({count:rows.length,bytes:rows.reduce((n,row)=>n+row.size,0)});
function check(bytes,row){
  // Both stores hash the full bytes on every get, including empty blobs.
  if(bytes===undefined)return false;
  if(bytes.byteLength!==row.size)fail('file_mismatch');
  return true;
}
function restore(folder,plan,store,apply,guard){
  const {head,device_head,collection,required}=plan;
  const allowed=new Set(plan.allowed);
  const present=[],recoverable=[],unavailable=[];
  for(const row of plan.attachments){
    const key=row.revision;
    if(check(store?.get(key),row))present.push(row);
    else if(allowed.has(key)&&check(folder.attachment(key),row))recoverable.push(row);
    else unavailable.push(row);
  }
  if(store&&!present.length&&!store.empty)fail('unrelated_store');
  guard();
  if(apply){
    // Re-read one at a time. The total history may exceed the backup limit.
    for(const row of recoverable){
      const bytes=folder.attachment(row.revision);
      if(!check(bytes,row))fail('file_missing');
      store.put(row.revision,bytes);
      if(!check(store.get(row.revision),row))fail('file_missing');
    }
    guard();
  }
  const complete=!unavailable.length&&(apply||!recoverable.length);
  return {valid:!apply||complete,applied:apply,complete,collection,head,device_head,required,
    present:count(present),recoverable,unavailable,restored:count(apply?recoverable:[])};
}
function pin(path){
  const {dev,ino}=lstatSync(path,{bigint:true});
  return ()=>{
    const now=lstatSync(path,{bigint:true,throwIfNoEntry:false});
    if(dev!==now?.dev||ino!==now?.ino)fail('concurrent_modification');
  };
}
function open(folder,plan,file,apply,guard,existing=true){
  const store=new SQLiteFileStore(file,{readOnly:!apply,existing});
  try{
    guard();
    const visit=()=>restore(folder,plan,store,apply,guard);
    return apply?store[repairTransaction](visit):visit();
  }finally{store.close();}
}

export function repairFiles(engine,folder,root,{log,sharedFiles,create=false,apply=false}={}){
  if(typeof create!=='boolean'||typeof apply!=='boolean'||typeof log!=='string'||typeof sharedFiles!=='string')
    fail('invalid_request');
  const path=pathFor(log,root);
  const file=sharedPath(sharedFiles,path,root,create);
  if(create)pathFor(file,root,true);
  const reader=storedReader(engine,path);
  try{
    const guards=[pin(path),pin(dirname(file))];
    if(!create)guards.push(pin(file));
    const guard=()=>{
      for(const check of guards)check();
      if(pathFor(path,root)!==path||sharedPath(file,path,root,create)!==file)fail('concurrent_modification');
      if(create)pathFor(file,root,true);
    };
    const plan=engine({op:'replica_repair',peer:parse(folder.serialize()),log:parse(reader.serialize())});
    if(!plan.valid)throw new ReplicaError(plan.error);
    guard();
    if(!create)return open(folder,plan,file,apply,guard);
    if(!apply)return restore(folder,plan,undefined,false,guard);
    return createDatabase(file,guard,temp=>open(folder,plan,temp,true,guard,false));
  }finally{reader.close();}
}
