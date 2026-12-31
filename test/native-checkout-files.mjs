import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {join,resolve} from 'node:path';
import {checkout,write,binary} from './standalone-checkout.mjs';
import {openBackup} from '../lib/backup.mjs';
import {loadEngine} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {SQLiteFileStore,StoredReplicaLog} from 'mdbase-blood/replica-store';

const engine=await loadEngine('wasm');
const source='Start.md',photo='Maps/Earth 🗺.jpg';
const before=Buffer.from([0,255,128,17,0,0,13,10,23]);
const after=Buffer.from([65,1,0,7,253,13,11]);
const note='![Map]('+photo+')\n';
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const read=(root,path)=>fs.readFileSync(join(root,path));
const put=(root,path,value)=>fs.writeFileSync(join(root,path),value);
const has=(root,path)=>fs.existsSync(join(root,path));
const settings={device:'camp',collection:'Hike',attachments:true};
const marker=dir=>JSON.parse(read(dir,'.mdbase/blood-replica/checkout.json')).payload;
const local=dir=>join(dir,'.mdbase/blood-replica/files.sqlite');
function workspace(t){
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','mixed-folder-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const a=join(home,'camp'),b=join(home,'desk');
  const log=join(home,'history.db'),shared=join(home,'history.files');
  const options={log,shared_files:shared};
  const sync=(dir,opts={})=>write(dir,'sync',{...options,...opts});
  const setup=()=>{
    write(a,'init',settings);
    sync(a,{create:true});
    return write(b,'join',{device:'desk',attachments:true,...options});
  };
  fs.mkdirSync(join(a,'Maps'),{recursive:true});
  put(a,source,note);
  put(a,photo,before);
  return {home,a,b,log,shared,options,sync,setup};
}

test('a single offline edit carries a note, a byte replacement and an empty new file',async t=>{
  const {a,b,log,shared,setup,sync}=workspace(t);
  put(a,'.env','private');
  fs.mkdirSync(join(a,'node_modules'));
  put(a,'node_modules/fixture.js','untracked');
  const connected=setup();
  assert.equal(connected.files.fetched.count,1);
  assert.equal(has(b,'.env'),false);
  assert.equal(has(b,'node_modules/fixture.js'),false);
  assert.deepEqual(read(b,photo),before);
  assert.equal(String(read(b,source)),note);
  assert.equal(marker(a).format,'mdbase-blood/checkout/2');
  const id=Object.keys(marker(a).disk.object_ids)[0];
  assert.equal(marker(b).disk.object_ids[id],photo);
  put(b,photo,after);
  put(b,source,note+'Changes\n');
  put(b,'Null.bin',Buffer.alloc(0));
  assert.deepEqual(checkout(b,'status').dirty.sort(),[source,photo,'Null.bin'].sort());
  const captured=write(b,'capture');
  assert.equal(captured.pending,1);
  assert.deepEqual(checkout(b,'view').dirty,[]);
  const sent=sync(b);
  assert.equal(sent.head.seq,1);
  assert.equal(sent.files.published.count,2);
  const got=sync(a);
  assert.deepEqual(got.written.sort(),[source,photo,'Null.bin'].sort());
  assert.equal(got.files.fetched.count,2);
  assert.deepEqual(read(a,photo),after);
  assert.equal(String(read(a,source)),note+'Changes\n');
  assert.equal(read(a,'Null.bin').length,0);
  assert.equal(marker(a).disk.object_ids[id],photo);
  assert.equal((await readLog(log,shared)).attachments.length,3);
  const renamed='Maps/Globe.jpg';
  fs.chmodSync(join(b,photo),0o640);
  fs.renameSync(join(a,photo),join(a,renamed));
  sync(a);
  sync(b);
  assert.deepEqual(read(b,renamed),after);
  assert.equal(fs.statSync(join(b,renamed)).mode&0o777,0o640);
  assert.equal(has(b,photo),false);
  assert.equal(marker(b).disk.object_ids[id],renamed);
  fs.unlinkSync(join(b,renamed));
  sync(b);
  sync(a);
  assert.equal(has(a,renamed),false);
  const snapshot=await readLog(log,shared);
  assert.equal(snapshot.head.seq,3);
  assert.deepEqual(Buffer.from(snapshot.get(digest(before))),before);
  assert.deepEqual(Buffer.from(snapshot.get(digest(after))),after);
  assert.deepEqual(Buffer.from(snapshot.get(digest(Buffer.alloc(0)))),Buffer.alloc(0));
});

async function readLog(log,shared){
  const result=spawnSync(binary,['peer','backup',log,JSON.stringify({files:shared})],{maxBuffer:136*1024*1024});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr.toString());
  return openBackup(engine,result.stdout);
}

test('mixed mode is explicit and never turns log data or local redirections into an attachment path',t=>{
  const {a,b,log,shared,options,sync,home}=workspace(t);
  write(a,'init',settings);
  assert.throws(()=>write(a,'sync',{log,create:true}),{code:'file_store_required'});
  assert.equal(fs.existsSync(log),false);
  assert.throws(()=>sync(a,{create:true,shared_files:log+'-wal'}),{code:'overlapping_stores'});
  assert.throws(()=>sync(a,{create:true,shared_files:join(a,'bytes.db')}),{code:'log_inside_checkout'});
  const link=join(a,'Maps/hard.jpg');
  fs.linkSync(join(a,photo),link);
  assert.throws(()=>write(a,'capture'),{code:'invalid_path'});
  fs.unlinkSync(link);
  sync(a,{create:true});
  assert.throws(()=>write(b,'join',{device:'desk',log}),{code:'unsupported_folder_seed'});
  assert.throws(()=>write(b,'join',{device:'desk',log,attachments:true}),{code:'file_store_required'});
  assert.equal(has(b,'.mdbase'),false);
  assert.equal(fs.existsSync(shared),true);
  fs.mkdirSync(join(b,'test'),{recursive:true});
  put(b,'test/unrelated.jpg',after);
  assert.throws(()=>write(b,'join',{device:'desk',attachments:true,...options}),{code:'nonempty_checkout'});
  assert.deepEqual(read(b,'test/unrelated.jpg'),after);
  fs.unlinkSync(join(b,'test/unrelated.jpg'));
  write(b,'join',{device:'desk',attachments:true,...options});
  const outside=join(home,'outside');
  fs.writeFileSync(outside,before);
  fs.unlinkSync(join(b,photo));
  fs.symlinkSync(outside,join(b,photo));
  assert.throws(()=>sync(b),{code:'invalid_path'});
  assert.deepEqual(fs.readFileSync(outside),before);
  fs.unlinkSync(join(b,photo));
  put(b,photo,before);
  assert.equal(sync(b).head.seq,0);
});

test('an absent byte store leaves the previous folder intact and can be refilled without a new entry',t=>{
  const {a,b,shared,setup,sync,home}=workspace(t);
  setup();
  put(a,photo,after);
  put(a,source,'Remote\n');
  const remote=sync(a).head;
  const empty=join(home,'empty.files');
  assert.throws(()=>sync(b,{shared_files:empty}),{code:'file_missing'});
  assert.equal(String(read(b,source)),note);
  assert.deepEqual(read(b,photo),before);
  const waiting=checkout(b,'view');
  assert.deepEqual(waiting.missing,[photo]);
  assert.deepEqual(waiting.missing_files,[{path:photo,revision:digest(after),size:after.length}]);
  assert.deepEqual(waiting.head,remote);
  assert.equal(String(read(b,source)),note);
  assert.throws(()=>sync(b,{shared_files:empty}),{code:'file_missing'});
  assert.equal(fs.existsSync(shared),true);
  const recovered=sync(b);
  assert.deepEqual(recovered.head,remote);
  assert.equal(recovered.files.fetched.count,1);
  assert.deepEqual(read(b,photo),after);
  assert.equal(String(read(b,source)),'Remote\n');
  assert.deepEqual(sync(b).written,[]);
  assert.equal(fs.existsSync(local(b)),true);
});

const choose=(row,how)=>({id:row.id,revision:row.revision,how});
const review=(root,choices,id='review')=>write(root,'resolve',{id,choices});
const localPhoto=Buffer.from([132,255,0,115,0,129]);

function conflict(ctx,withNote=false,remove=false){
  const {a,b,sync,setup}=ctx;
  setup();
  if(remove)fs.unlinkSync(join(b,photo));
  else put(b,photo,localPhoto);
  if(withNote)put(b,source,'A local draft\n');
  const queued=write(b,'capture');
  assert.equal(queued.pending,1);
  put(a,photo,after);
  sync(a);
  const lost=sync(b);
  assert.equal(lost.held.length,1);
  assert.equal(lost.held[0].problem.reason,'revision');
  assert.equal(lost.written.length,0);
  const view=checkout(b,'view');
  assert.equal(view.reviewable,true);
  assert.equal(view.file_holds.length,1);
  const [row]=view.file_holds;
  assert.equal(row.path,photo);
  assert.equal(row.base_revision,digest(before));
  assert.equal(row.theirs.revision,digest(after));
  if(remove){
    assert.equal(row.removed,true);
    assert.equal(has(b,photo),false);
  }else{
    assert.equal(row.mine.revision,digest(localPhoto));
    assert.deepEqual(read(b,photo),localPhoto);
  }
  return view;
}

for(const action of ['keep_both','keep_mine','take_theirs','delete']){
  test('review an offline byte replacement with '+action,t=>{
    const ctx=workspace(t),{a,b,sync}=ctx;
    const [row]=conflict(ctx).file_holds;
    assert.throws(()=>review(b,[{...choose(row,'use'),text:'not bytes'}]),{code:'invalid_request'});
    const result=review(b,[choose(row,action)]);
    assert.equal(checkout(b,'view').held.length,0);
    assert.equal(!!result.receipt,action!=='take_theirs');
    sync(b);sync(a);
    const copies=Object.keys(marker(a).disk.assets);
    assert.deepEqual(copies.sort(),Object.keys(marker(b).disk.assets).sort());
    for(const dir of [a,b]){
      if(action==='delete'){assert.equal(has(dir,photo),false);continue;}
      assert.deepEqual(read(dir,photo),action==='keep_mine'?localPhoto:after);
      if(action==='keep_both'){
        assert.equal(copies.length,2);
        const copy=copies.find(p=>p!==photo);
        assert.match(copy,/ \(conflict .*?\)\.jpg$/);
        assert.deepEqual(read(dir,copy),localPhoto);
      }
    }
  });
}
test('a rejected photo and note are reviewed together and a later upload invalidates the choice',t=>{
  const ctx=workspace(t),{a,b,sync}=ctx;
  const original=conflict(ctx,true);
  const file=choose(original.file_holds[0],'keep_both');
  const text=choose(original.record_holds[0],'keep_mine');
  assert.throws(()=>review(b,[text]),{code:'incomplete_review'});
  assert.throws(()=>review(b,[file]),{code:'incomplete_review'});
  const newer=Buffer.from([3,0,12,1]);
  put(a,photo,newer);sync(a);sync(b);
  assert.throws(()=>review(b,[text,file]),{code:'hold_changed'});
  assert.equal(String(read(b,source)),'A local draft\n');
  assert.deepEqual(read(b,photo),localPhoto);
  const current=checkout(b,'view');
  assert.notEqual(current.file_holds[0].revision,file.revision);
  const decision=choose(current.file_holds[0],'keep_both');
  review(b,[decision,text]);
  sync(b);sync(a);
  for(const dir of [a,b]){
    assert.equal(String(read(dir,source)),'A local draft\n');
    assert.deepEqual(read(dir,photo),newer);
    const copy=Object.keys(marker(dir).disk.assets).find(p=>p!==photo);
    assert.deepEqual(read(dir,copy),localPhoto);
  }
});
test('standalone and Wasm review the same retained note and photo without changing the original receipt',t=>{
  const ctx=workspace(t),{a,b,sync}=ctx;
  const before=conflict(ctx,true),[row]=before.file_holds,[note]=before.record_holds;
  const folder=ReplicaFolder.open(engine,b);
  try{
    assert.deepEqual(folder.view().file_holds,before.file_holds);
    assert.deepEqual(folder.view().record_holds,before.record_holds);
    const keep=choose(row,'keep_both');
    assert.throws(()=>folder.resolveHolds('one-choice',[keep]),{code:'incomplete_review'});
    assert.throws(()=>folder.resolveHolds('old',[{...keep,revision:'stale'},choose(note,'keep_mine')]),{code:'hold_changed'});
    const result=folder.resolveHolds('restore',[keep,{...choose(note,'use'),text:'Merged\\n'}]);
    assert.equal(result.receipt.state,'pending');
    assert.deepEqual(folder.view().held,[]);
    assert.deepEqual(Buffer.from(folder.attachment(row.mine.revision)),localPhoto);
  }finally{folder.close();}
  assert.equal(checkout(b,'view').held.length,0);
  assert.equal(sync(b).head.seq,2);
  sync(a);
  for(const dir of [a,b]){
    assert.equal(String(read(dir,source)),'Merged\\n');
    assert.deepEqual(read(dir,photo),after);
    const copy=Object.keys(marker(dir).disk.assets).find(path=>path!==photo);
    assert.deepEqual(read(dir,copy),localPhoto);
  }
  const view=checkout(b,'view');
  assert.equal(view.rejections[before.held[0].mutation].problem.reason,'revision');
});

test('both hosts restrict explicit file publication to locally verified content',t=>{
  const ctx=workspace(t),{a,b,sync,setup}=ctx;
  setup();
  const id=Object.keys(marker(a).disk.object_ids)[0];
  const original=checkout(a,'view').visible.objects[id].content;
  const api=(mutation,...ops)=>write(a,'submit',{id:mutation,mutation:{ops}});
  const op={op:'file_put',id:'copy',path:'Copy.png',content:original};
  for(const [key,code,content] of [['absent','file_missing',{...original,revision:digest(after),blob_id:digest(after).slice(7)}],
    ['length','file_mismatch',{...original,size:0}]]){
    const invalid={...op,content};
    assert.throws(()=>api(key,invalid),{code});
    const node=ReplicaFolder.open(engine,a);
    try{
      assert.throws(()=>node.submit(key,invalid),{code});
      assert.equal(node.receipt(key),undefined);
      assert.equal(node.pending,0);
    }finally{node.close();}
    assert.equal(has(a,op.path),false);
  }
  assert.equal(api('copy',op).receipt.state,'pending');
  assert.deepEqual(read(a,op.path),before);
  api('move',{op:'file_move',id:'copy',from:op.path,to:'Moved.png',if_revision:digest(before)});
  assert.equal(sync(a).head.seq,2);sync(b);
  assert.deepEqual(read(b,'Moved.png'),before);
  api('delete',{op:'file_delete',id:'copy',if_revision:digest(before)});
  assert.equal(sync(a).head.seq,3);sync(b);
  assert.equal(has(b,'Moved.png'),false);
  assert.deepEqual(read(b,photo),before);
});

test('a rejected file removal is a deletion, never a zero-byte upload',t=>{
  const ctx=workspace(t),{a,b,sync}=ctx;
  const [row]=conflict(ctx,false,true).file_holds;
  assert.throws(()=>review(b,[choose(row,'keep_both')]),{code:'invalid_request'});
  review(b,[choose(row,'keep_mine')]);
  sync(b);sync(a);
  assert.equal(has(a,photo),false);
  assert.equal(has(b,photo),false);
});

const probe=process.env.MDBASE_PEER_PROBE||'build/host-probe';
function kill(root,action,input,cut){
  const result=spawnSync(probe,['checkout',action,root,JSON.stringify(input),'--apply'],{
    env:{...process.env,MDBASE_TEST_KILL_AFTER:cut},encoding:'utf8',timeout:30000
  });
  assert.ifError(result.error);
  assert.equal(result.signal,'SIGKILL',[action,cut,result.stderr,result.stdout].join(' '));
}
const capturing=['peer-before-object','peer-object','capturing','peer-before-state','peer-state','peer-before-commit','peer-commit','checkpoint'];
const receiving=['peer-before-entry','peer-entry','peer-before-commit','peer-commit','peer-before-object','peer-object'];
const installing=['projecting','published','backup-0','install-0','backup-1','install-1','committed','release-new','retired','checkpoint'];
const clients=process.env.MDBASE_TEST_CHECKOUT?['standalone','native','wasm']:['standalone'];
for(const reader of clients){
const recoveryEngine=reader==='native'?await loadEngine('native'):engine;
async function resume(ctx,dir){
  if(reader==='standalone')return ctx.sync(dir);
  const peer=ReplicaFolder.open(recoveryEngine,dir);
  try{
    const log=StoredReplicaLog.open(recoveryEngine,ctx.log);
    try{
      const sharedFiles=new SQLiteFileStore(ctx.shared);
      try{return await peer.sync(log,{sharedFiles});}finally{sharedFiles.close();}
    }finally{log.close();}
  }finally{peer.close();}
}
test(reader+' recovers a two-file external edit after losing the queue reply or an immutable object write',{timeout:120000},async t=>{
  for(const cut of capturing){
    const ctx=workspace(t),{a,b,sync,setup}=ctx;
    setup();
    put(a,photo,after);put(a,source,'Changed\n');
    kill(a,'capture',{},cut);
    assert.deepEqual(read(a,photo),after);
    assert.equal(String(read(a,source)),'Changed\n');
    const result=await resume(ctx,a);
    assert.equal(result.head.seq,1,cut);
    assert.equal(result.pending,0,cut);
    assert.equal(sync(a).head.seq,1,cut);
    sync(b);
    assert.deepEqual(read(b,photo),after);
    assert.equal(String(read(b,source)),'Changed\n');
  }
  t.diagnostic(capturing.length+' interrupted mixed captures');
});
test(reader+' resumes a mixed installation after a lost log reply, file transfer or journal commit',{timeout:120000},async t=>{
  for(const cut of [...receiving,...installing]){
    const ctx=workspace(t),{a,b,sync,setup,options}=ctx;
    setup();
    put(a,photo,after);put(a,source,'Remote\n');
    const end=sync(a).head;
    kill(b,'sync',options,cut);
    if(installing.includes(cut)&&cut!=='checkpoint'){
      assert.throws(()=>checkout(b,'status'),{code:'recovery_required'},cut);
    }
    const result=await resume(ctx,b);
    assert.deepEqual(result.head,end,cut);
    assert.equal(result.pending,0,cut);
    assert.equal(String(read(b,source)),'Remote\n');
    assert.deepEqual(read(b,photo),after);
    assert.equal(has(b,'.mdbase-blood-txn'),false);
    assert.deepEqual(checkout(b,'status').dirty,[]);
    assert.deepEqual(sync(b).written,[]);
    assert.equal(sync(a).head.seq,1);
  }
  t.diagnostic((receiving.length+installing.length)+' interrupted mixed installations');
});
test(reader+' recovers one copy after interruption of a review that keeps both photos',{timeout:120000},async t=>{
  const cuts=['capturing','peer-before-state','peer-state','peer-commit','projecting','published','backup-0',
    'install-0','install-1','committed','release-new','retired'];
  for(const cut of cuts){
    const ctx=workspace(t),{a,b,sync}=ctx;
    const [row]=conflict(ctx).file_holds;
    const request={id:'both',choices:[choose(row,'keep_both')]};
    kill(b,'resolve',request,cut);
    const result=await resume(ctx,b);
    assert.equal(result.head.seq,2,cut);
    assert.deepEqual(result.held,[],cut);
    assert.equal(sync(a).head.seq,2,cut);
    for(const dir of [a,b]){
      const paths=Object.keys(marker(dir).disk.assets);
      assert.equal(paths.length,2,cut);
      assert.deepEqual(read(dir,photo),after);
      assert.deepEqual(read(dir,paths.find(p=>p!==photo)),localPhoto);
    }
  }
  t.diagnostic(cuts.length+' interrupted choices');
});
}
