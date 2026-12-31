import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,existsSync,symlinkSync,linkSync,unlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SQLiteFileStore} from 'mdbase-blood/replica-store';

const cli=resolve(process.env.MDBASE_PEER_BINARY||'build/mdbase-local');
const key=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const sample=Uint8Array.of(0,0xff,0xfe,0x80,10,13,0,1);
const next=sample.slice(1);
const path='Maps/Map 🏔.jpg';
const log='history.db',shared='common.db';
const names={a:'camp.db',b:'desk.db'};
const stores=device=>({log,files:device+'.files',shared_files:shared});
const op=(id,token,device='a')=>({id,files:stores(device).files,path,file_id:'map',...(token?{if_revision:token}:{})});
const sampleRef={file_id:'map',files:'a.files'};
function setup(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','peer-bytes-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  function call(command,endpoint,input,{body,error,apply=true}={}){
    const raw=command==='get-file';
    const args=['peer',command,names[endpoint]??endpoint,JSON.stringify(input)];
    if(apply&&!raw)args.push('--apply');
    const result=spawnSync(cli,args,{cwd:root,input:body,timeout:30000,maxBuffer:72*1024*1024});
    assert.ifError(result.error);
    assert.equal(result.signal,null,result.stderr.toString());
    assert.equal(result.status,error?1:0,[command,result.stderr,result.stdout.subarray(0,250)].join(' '));
    if(raw){
      if(!error)return new Uint8Array(result.stdout);
      assert.equal(result.stdout.length,0,'diagnostics leaked into a binary download');
    }
    const answer=JSON.parse(raw?result.stderr:result.stdout);
    if(error)assert.equal(answer.error?.code,error,JSON.stringify(answer));
    else assert.equal(answer.valid,true,JSON.stringify(answer));
    return answer;
  }
  call('init',log,{collection:'Creek',initial:{files:{'Start.md':'![Map](Maps/Map 🏔.jpg)\n'}}});
  for(const device of ['a','b'])call('join',device,{log,device});
  return {call,root,put:(input,body,error,device='a')=>call('put-file',device,input,{body,error}),
    get:(ref,error,device='a')=>call('get-file',device,ref,{error}),
    sync:(device,error)=>call('sync',device,stores(device),{error})};
}

for(const problem of ['file_mismatch','file_missing'])
test('a blocked upload does not strand a confirmed download on '+problem,t=>{
  const {root,put,sync,get}=setup(t);
  put(op('my-photo'),sample);
  put({...op('their-photo',null,'b'),file_id:'other',path:'other.jpg'},next,undefined,'b');
  sync('b');
  const db=new DatabaseSync(join(root,problem==='file_mismatch'?shared:'a.files'));
  try{
    if(problem==='file_mismatch')db.prepare('INSERT INTO mdb_file_bytes VALUES (?,?)').run(key(sample),new Uint8Array(sample.length));
    else db.prepare('DELETE FROM mdb_file_bytes WHERE revision=?').run(key(sample));
    for(let i=0;i<2;i++){
      sync('a',problem);
      assert.deepEqual(get({file_id:'other',files:'a.files'}),next);
    }
    if(problem==='file_mismatch')db.prepare('DELETE FROM mdb_file_bytes WHERE revision=?').run(key(sample));
    else db.prepare('INSERT INTO mdb_file_bytes VALUES (?,?)').run(key(sample),sample);
  }finally{db.close();}
  const ok=sync('a');
  assert.equal(ok.head.seq,2);
  assert.equal(ok.pending,0);
  assert.deepEqual(ok.files.fetched,{count:0,bytes:0});
  assert.deepEqual(get(sampleRef),sample);
});

test('a replacement on one device survives a retry of the first upload from the other device',t=>{
  const {call,put,get,sync,root}=setup(t);
  const first=op('camp-1');
  const claim=put(first,sample);
  assert.equal(claim.receipt.state,'pending');
  assert.equal(claim.revision,key(sample));
  assert.deepEqual(get(sampleRef),sample);
  assert.deepEqual(sync('a').files.published,{count:1,bytes:sample.length});
  assert.deepEqual(sync('b').files.fetched,{count:1,bytes:sample.length});
  assert.deepEqual(get({files:'b.files',path},undefined,'b'),sample);
  put(op('desk-1',claim.revision,'b'),next,undefined,'b');
  sync('b');
  sync('a');
  const replay=put(first,sample);
  assert(replay.replayed);
  assert.equal(replay.receipt.seq,1);
  assert.equal(replay.pending,0);
  assert.deepEqual(get(sampleRef),next);
  put(first,next,'mutation_collision');
  put({...first,path:'other.png'},sample,'mutation_collision');
  put(op('camp-1',claim.revision),sample,'mutation_collision');
  put(op('camp-2'),sample,'file_exists');
  put(op('camp-3',claim.revision),sample,'revision');
  get({...sampleRef,if_revision:claim.revision},'revision');
  assert.deepEqual(get({...sampleRef,if_revision:key(next)}),next);
  assert.equal(call('status',log,{}).head.seq,2);
  const bytes=new SQLiteFileStore(join(root,shared));
  try{
    assert.deepEqual(bytes.get(key(sample)),sample);
    assert.deepEqual(bytes.get(key(next)),next);
  }finally{bytes.close();}
});

test('checks stdin, preserves zero-length and arbitrary bytes, deduplicates across paths',t=>{
  const {put,get,sync,call}=setup(t);
  const input={...op('camp-1'),size:sample.length,revision:key(sample)};
  put(input,next,'file_mismatch');
  put({...input,size:1},sample,'file_mismatch');
  put({...input,revision:key(next)},sample,'file_mismatch');
  put(input,sample);
  put({...input,id:'camp-2',path:'other.png',file_id:'map2'},sample);
  put({...op('camp-3'),path:'empty.txt',file_id:'blank'},new Uint8Array());
  const big=Uint8Array.from({length:1048576+257},(_,i)=>i%251);
  put({...op('camp-4'),path:'data.bin',file_id:'data'},big);
  assert.deepEqual(sync('a').files.published,{count:3,bytes:sample.length+big.length});
  assert.deepEqual(call('sync','b',{...stores('b'),limit:1}).files.fetched,{count:3,bytes:sample.length+big.length});
  assert.deepEqual(sync('b').files.fetched,{count:0,bytes:0});
  const read=path=>get({files:'b.files',path},undefined,'b');
  assert.deepEqual(read('other.png'),sample);
  assert.deepEqual(read('empty.txt'),new Uint8Array());
  assert.deepEqual(read('data.bin'),big);
  get({files:'a.files',path:'Start.md'},'file_not_found');
  get({files:'a.files',path:'none.txt'},'file_not_found');
  get({...sampleRef,path},'invalid_request');
});

test('an interrupted receiver can recover at the same head and refuses stale metadata and corrupt bytes',t=>{
  const {put,get,sync,call,root}=setup(t);
  const token=put(op('camp-1'),sample).revision;
  call('sync','a',{log});
  sync('b','file_missing');
  assert.equal(call('status','b',{}).head.seq,1);
  get({files:'b.files',file_id:'map'},'file_missing','b');
  const db=new DatabaseSync(join(root,shared));
  try{
    db.prepare('INSERT INTO mdb_file_bytes VALUES(?,?)').run(token,new Uint8Array(sample.length));
    sync('b','file_mismatch');
    db.prepare('UPDATE mdb_file_bytes SET content=? WHERE revision=?').run(sample,token);
    assert.equal(sync('b').files.fetched.count,1);
    assert.deepEqual(get({files:'b.files',path},undefined,'b'),sample);
    assert.equal(call('status',log,{}).head.seq,1);
  }finally{db.close();}
  const local=new DatabaseSync(join(root,'a.files'));
  try{
    local.prepare('UPDATE mdb_file_bytes SET content=? WHERE revision=?').run(next,token);
    get(sampleRef,'file_mismatch');
    sync('a','file_mismatch');
    put(op('camp-1'),sample,'file_mismatch');
  }finally{local.close();}
});

test('does not publish metadata when the sender has no bytes, or use other databases as file stores',t=>{
  const {root,call,put,sync}=setup(t);
  call('put-file','a',op('camp-1'),{body:sample,apply:false,error:'read_only'});
  assert(!existsSync(join(root,'a.files')));
  put(op('camp-1'),sample);
  call('sync','a',{log,files:'a.files'},{error:'invalid_request'});
  call('sync','a',{...stores('a'),files:'missing.files'},{error:'file_missing'});
  call('sync','a',{...stores('a'),files:'./common.db'},{error:'overlapping_stores'});
  call('sync','a',{...stores('a'),shared_files:log+'-journal'},{error:'overlapping_stores'});
  call('sync','a',{...stores('a'),files:names.b},{error:'wrong_store'});
  symlinkSync('a.files',join(root,'symlink'));
  call('sync','a',{...stores('a'),files:'symlink'},{error:'invalid_path'});
  linkSync(join(root,'a.files'),join(root,'link'));
  sync('a','invalid_path');
  unlinkSync(join(root,'link'));
  assert.equal(call('status',log,{}).head.seq,0);
  assert.equal(call('status','a',{}).pending,1);
  assert.equal(sync('a').head.seq,1);
});
