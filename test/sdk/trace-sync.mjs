// Observe synchronization inside the SDK child only. The wrapper receives
// the probe and destination once, before the first SDK packet.
import assert from 'node:assert/strict';
import {readFileSync,unlinkSync,existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {join,dirname} from 'node:path';

export async function openTraced(f,options,root){
  const file=join(dirname(f.folder),'sync.log');
  process.env.MDBASE_SYNC_TRACE=file;
  process.env.MDBASE_SYNC_RUNTIME=options.binary;
  try{
    const session=await f.open({...options,binary:join(root,'test/trace-sync-host')});
    return {session,file};
  }finally{
    delete process.env.MDBASE_SYNC_TRACE;
    delete process.env.MDBASE_SYNC_RUNTIME;
  }
}

// Outside timed windows, after the host has closed all its descriptors.
// A v2 fallback would not rotate the token, even for an accepted edit.
export function token(f){
  const path=join(f.folder,'.mdbase/blood/blood-v1.sqlite');
  if(!existsSync(path))return;
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='local_publication'").get())return;
    const {token}=db.prepare('SELECT token FROM local_publication WHERE singleton=1').get();
    assert.match(token,/^[0-9a-f]{64}$/);
    return token;
  }finally{ db.close(); }
}

// Switch only the benchmark's freshly seeded, closed duplicate.
export async function setMode(f,mode){
  assert(['wal','delete'].includes(mode));
  const db=new DatabaseSync(join(f.folder,'.mdbase/blood/blood-v1.sqlite'));
  try{
    assert.equal(db.prepare('PRAGMA journal_mode='+mode).get().journal_mode,mode);
  }finally{
    db.close();
  }
}

export function readTrace(file,windows){
  const events=readFileSync(file,'utf8').trim().split('\n').map(s=>{
    const [start,end,kind,data,rc]=s.split(' ');
    assert.equal(rc,'0');
    assert(['0','1'].includes(data));
    return {start:BigInt(start),end:BigInt(end),kind,op:data==='1'?'data':'full'};
  });
  unlinkSync(file);
  return windows.map(([begin,stop])=>{
    const calls=events.filter(e=>e.start>=begin&&e.end<=stop);
    assert(calls.length>0,'No intercepted sync calls during this publication');
    return calls.map(e=>[e.kind,e.op,Number(e.end-e.start)]);
  });
}
