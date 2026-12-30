// Send the exact Hold returned by the SDK back to a real server. The SDK
// itself constructs the versioned CBOR choice, including its digest.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {join} from 'node:path';
import {rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {folderFixture,binary,hello,request} from './stdio-fixture.mjs';
import {Collection} from '../../lib/local.mjs';

const outside='editor version 🐚\r\n';
const accepted='---\ntitle: accepted\n---\nfirst\n';
const changed={code:'conflict',reason:'hold_changed'};
const include={document:true};
const answers=['keep_mine','take_theirs','use','delete','keep_both'];
const answer=(c,row,how)=>c.resolveHold(row,how,how==='use'?'manual\n':undefined);
const choice=({id,since,...rest})=>rest;
const options=bin=>({binary:bin,apply:true});
const setup=t=>folderFixture(t,{'mdbase.yaml':'spec_version: "0.3.0"\n','a.md':'first\n','b.md':'second\n'});

async function external(f,path='a.md',body=outside,document=accepted,backend='wasm'){
  const local=await Collection.open(f.folder,{backend});
  try{
    const a=await local.get(path);
    f.write(path,body);
    await local.replace(a,document,{ifRevision:a.revision});
    assert.ok((await local.holds()).some(h=>h.id===a.id));
  }finally{await local.close()}
}

async function held(t,bin){
  const f=setup(t);
  // A concurrent edit through Blood's SDK is refused immediately. Use
  // its local folder API to leave the two versions for the SDK to review.
  if(bin===binary)await external(f);
  const h=await f.open(options(bin));
  const c=h.client;
  const a=await c.get({path:'a.md'});
  if(bin!==binary){
    f.write('a.md',outside);
    const w=await c.update(a,{ifRevision:a.revision,patch:{title:'accepted'}});
    assert.equal(w.receipt.state,'confirmed');
    assert.equal(w.receipt.published,'not_published');
  }
  assert.equal((await c.getStatus()).holds,1);
  const [row]=await c.listHolds();
  assert.equal(row.id,a.id);
  assert.ok(Number.isSafeInteger(row.since));
  assert.deepEqual(choice(row),{path:'a.md',reason:'unknown_provenance',mine:outside,theirs:accepted,saves:1});
  return {f,h,c,row};
}

async function resolve(t,bin,how){
  const {f,h,c,row}=await held(t,bin);
  const forged=[{since:row.since-1},{path:'b.md'},{mine:'wrong'},{theirs:'wrong'},{saves:2}];
  for(const field of forged)await assert.rejects(answer(c,{...row,...field},how),changed);
  assert.deepEqual(await c.listHolds(),[row]);
  assert.equal(f.read('a.md'),row.mine);
  const w=await answer(c,row,how);
  assert.equal((await w.published).state,'confirmed');
  // In Connect, taking the already accepted side can release the hold
  // without submitting anything. Blood journals the publication itself.
  if(bin!==binary && how==='take_theirs'){
    assert.equal(w.mutationId,row.id);
    await assert.rejects(c.receipt(w.mutationId),{code:'not_found'});
  }else assert.equal((await c.receipt(w.mutationId)).published,'published');
  assert.deepEqual(await c.listHolds(),[]);
  await assert.rejects(answer(c,row,how),{code:'not_found'});
  await h.close();
  const restarted=await f.open(options(bin));
  const client=restarted.client;
  assert.deepEqual(await client.listHolds(),[]);
  if(how==='delete'){
    assert.equal(await client.find(row.id),null);
    assert.throws(()=>f.read('a.md'),{code:'ENOENT'});
  }else{
    const expected=how==='keep_mine'?row.mine:how==='use'?'manual\n':row.theirs;
    assert.equal((await client.get(row.id,{include})).document,expected);
    assert.equal(f.read('a.md'),expected);
  }
  const {records}=await client.query({},{include});
  const docs=records.map(r=>r.document).sort();
  if(how==='keep_both')assert.deepEqual(docs,[row.mine,row.theirs,'second\n'].sort());
  await restarted.close();
  return docs;
}

async function stale(t,bin){
  const {f,h,c,row}=await held(t,bin);
  f.write('a.md','editing\n');
  await c.getStatus();
  const [next]=await c.listHolds();
  assert.deepEqual(next,{...row,saves:2,mine:'editing\n'});
  for(const how of answers)await assert.rejects(answer(c,row,how),changed);
  assert.equal(f.read('a.md'),next.mine);
  await h.close();
  f.write('a.md',outside);
  const restart=await f.open(options(bin));
  const fresh=restart.client;
  await fresh.getStatus();
  const [again]=await fresh.listHolds();
  assert.deepEqual(again,{...row,saves:3});
  await assert.rejects(answer(fresh,row,'take_theirs'),changed);
  assert.equal(f.read('a.md'),row.mine);
  const ok=await answer(fresh,again,'take_theirs');
  assert.equal((await ok.published).state,'confirmed');
  assert.equal(f.read('a.md'),row.theirs);
  await restart.close();
  return choice(again);
}

for(const [name,exercise] of [
  ...answers.map(how=>['publishes the reviewed versions with '+how,(t,bin)=>resolve(t,bin,how)]),
  ['refuses a stale choice across a restart even when the outside text returns',stale],
]){
  test(name,async t=>{
    const result=await exercise(t,binary);
    const reference=process.env.MDBASE_REFERENCE_STDIO;
    if(reference)assert.deepEqual(result,await exercise(t,reference));
  });
}

test('a conditional choice immediately checks disk even without a subscription or refresh',async t=>{
  const {f,c,row}=await held(t,binary);
  f.write('a.md','new\n');
  await assert.rejects(answer(c,row,'take_theirs'),changed);
  assert.equal(f.read('a.md'),'new\n');
  const [second]=await c.listHolds();
  assert.deepEqual(second,{...row,saves:2,mine:'new\n'});
  rmSync(join(f.folder,'a.md'));
  await assert.rejects(answer(c,second,'keep_both'),changed);
  const [deleted]=await c.listHolds();
  assert.deepEqual(deleted,{...row,saves:3,mine:'',reason:'deleted_elsewhere'});
  f.write('a.md','');
  await assert.rejects(answer(c,deleted,'delete'),changed);
  const [empty]=await c.listHolds();
  assert.deepEqual(empty,{...row,saves:4,mine:''});
  assert.equal(f.read('a.md'),'');
  await (await answer(c,empty,'take_theirs')).published;
  assert.equal(f.read('a.md'),row.theirs);
});

test('an unreadable outside save is distinct from an empty file or deletion',async t=>{
  const {f,c,row}=await held(t,binary);
  f.write('a.md',Buffer.from([255,254]));
  const [unreadable]=await c.listHolds();
  assert.deepEqual(unreadable,{...row,mine:'',saves:2,reason:'read_only'});
  assert.equal((await c.get(row.id)).state.hold.reason,'read_only');
  for(const how of answers)await assert.rejects(answer(c,unreadable,how),changed);
  f.write('a.md',row.mine);
  await assert.rejects(answer(c,row,'take_theirs'),changed);
  const [fixed]=await c.listHolds();
  assert.deepEqual(fixed,{...row,saves:3});
  await (await answer(c,fixed,'take_theirs')).published;
  assert.equal(f.read('a.md'),accepted);
});

test('another hold may change without invalidating the reviewed one',async t=>{
  const f=setup(t);
  await external(f);
  await external(f,'b.md','second external\n','second accepted\n');
  const h=await f.open(options(binary));
  const c=h.client;
  const rows=await c.listHolds();
  const a=rows.find(r=>r.path==='a.md'),b=rows.find(r=>r.path==='b.md');
  assert.ok(a&&b);
  f.write('b.md','outside again\n');
  await (await answer(c,a,'take_theirs')).published;
  assert.equal(f.read('a.md'),a.theirs);
  assert.equal(f.read('b.md'),'outside again\n');
  await assert.rejects(answer(c,b,'take_theirs'),changed);
  assert.deepEqual(await c.listHolds(),[{...b,mine:'outside again\n',saves:2}]);
});

test('a new notification does not authorize an older dialog on the same connection',async t=>{
  const {f,c,row}=await held(t,binary);
  const seen=[];
  const off=c.onHolds(rows=>seen.push(...rows));
  try {
    const until=async n=>{
      const end=Date.now()+10000;
      while(!seen.some(hold=>hold.saves===n)){
        if(Date.now()>end)assert.fail('Missing hold version '+n);
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    };
    await until(1);
    f.write('a.md','new version\n');
    await c.getStatus();
    await until(2);
    await assert.rejects(answer(c,row,'delete'),changed);
    assert.equal(f.read('a.md'),'new version\n');
    await (await answer(c,seen.at(-1),'keep_mine')).published;
  }finally{off()}
});

test('a delayed choice cannot answer a later conflict on the same record',async t=>{
  const {f,h,c,row}=await held(t,binary);
  await (await answer(c,row,'keep_mine')).published;
  await h.close();
  await external(f,'a.md','new outside\n','new accepted\n');
  const h2=await f.open(options(binary));
  const client=h2.client;
  const [again]=await client.listHolds();
  assert.equal(again.id,row.id);
  assert.equal(again.saves,1);
  for(const how of answers)await assert.rejects(answer(client,row,how),changed);
  assert.deepEqual(await client.listHolds(),[again]);
  assert.equal(f.read('a.md'),again.mine);
  await (await answer(client,again,'use')).published;
  assert.equal(f.read('a.md'),'manual\n');
});

test('repeated identical conflicts cannot reuse a reviewed time after a clock rollback',async t=>{
  const f=setup(t);
  await external(f);
  // Simulate an earlier observation on a machine far ahead of our clock.
  const future=253402214400000;
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'));
  try{db.prepare('UPDATE file_holds SET since=?').run(future)}finally{db.close()}
  const h=await f.open(options(binary));
  const [row]=await h.client.listHolds();
  assert.equal(row.since,future);
  await (await answer(h.client,row,'keep_mine')).published;
  await h.close();
  f.write('a.md','first\n');
  await external(f);
  const restart=await f.open(options(binary));
  const c=restart.client;
  const [next]=await c.listHolds();
  assert.deepEqual(next,{...row,since:future+1});
  await assert.rejects(answer(c,row,'delete'),changed);
  assert.equal(f.read('a.md'),outside);
  await (await answer(c,next,'take_theirs')).published;
  assert.equal(f.read('a.md'),accepted);
});

test('a Wasm reader and a native reader share observed changes and forget settled versions',async t=>{
  const {f,h,row}=await held(t,binary);
  await h.close();
  f.write('a.md','away\n');
  const local=await Collection.open(f.folder,{backend:'wasm'});
  try{
    assert.equal((await local.holds())[0].id,row.id);
    await local.rescan();
    await local.rescan();
  }finally{await local.close()}
  f.write('a.md',outside);
  const next=await f.open(options(binary));
  const c=next.client;
  await assert.rejects(answer(c,row,'delete'),changed);
  const [current]=await c.listHolds();
  assert.deepEqual(current,{...row,saves:3});
  await (await answer(c,current,'keep_mine')).published;
  await next.close();
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
  try{assert.deepEqual(db.prepare('SELECT * FROM hold_versions').all(),[])}
  finally{db.close()}
});

test('legacy stores adopt open holds on first read without exposing extra fields',async t=>{
  const f=setup(t);
  await external(f);
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'));
  try{db.exec('DROP TABLE hold_versions')}finally{db.close()}
  const h=await f.open(options(binary));
  const [row]=await h.client.listHolds();
  assert.equal(row.saves,1);
  assert.equal(row.mine,outside);
  await (await answer(h.client,row,'take_theirs')).published;
  assert.equal(f.read('a.md'),accepted);
});

test('malformed versioned targets can never fall back to unconditional choices',async t=>{
  const {f,c,row}=await held(t,binary);
  const id=Buffer.from(row.id.replaceAll('-',''),'hex'),hash=Buffer.alloc(32);
  for(const v of [[],[1,id],[0,id,hash],[1,id,hash,1],[1,hash,hash],[1,id,id],[1,id,null],['1',id,hash]]){
    await assert.rejects(c.call('resolve_hold',new Map([[0,v],[1,1]])),{code:'invalid_request'});
  }
  assert.deepEqual(await c.listHolds(),[row]);
  assert.equal(f.read('a.md'),outside);
});

const probe=process.env.MDBASE_DATA_PROBE;
if(probe)for(const recovery of ['stdio','wasm']){
  test('the reviewed pair or its resolution survives process death with '+recovery+' recovery',{timeout:120000},async t=>{
    const before=['before-prepare','prepared','published','backup-0','install-0'];
    const after=['committed','release-new','retired','before-identity','during-identity','before-commit','identity'];
    for(const point of [...before,...after]){
      const {f,h,c,row}=await held(t,binary);
      f.write('a.md','revised outside\n');
      const [reviewed]=await c.listHolds();
      assert.deepEqual(reviewed,{...row,mine:'revised outside\n',saves:2});
      await h.close();
      const digest=createHash('sha256').update(sdk.encode(sdk.wire.hold.enc(reviewed))).digest();
      const id=Buffer.from(reviewed.id.replaceAll('-',''),'hex');
      const params=new Map([[0,[1,id,digest]],[1,sdk.wire.holdResolution.enc('take_theirs')]]);
      const input=Buffer.concat([hello([{major:1,minor:3}]),request(3,'resolve_hold',params)]);
      const child=spawnSync(probe,[...f.args,'--apply'],{
        input,timeout:15000,env:{...process.env,MDBASE_TEST_KILL_AFTER:point},
      });
      assert.equal(child.signal,'SIGKILL',point+' '+child.stderr);
      if(recovery==='wasm'){
        const local=await Collection.open(f.folder,{backend:'wasm'});
        await local.close();
      }
      const next=await f.open(options(binary));
      const client=next.client;
      const resolved=after.includes(point);
      assert.equal(f.read('a.md'),resolved?reviewed.theirs:reviewed.mine,point);
      assert.deepEqual(await client.listHolds(),resolved?[]:[reviewed],point);
      const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
      try{
        assert.equal(db.prepare('SELECT COUNT(*) n FROM pending').get().n,0,point);
        assert.equal(db.prepare('SELECT saves FROM hold_versions').get()?.saves,resolved?undefined:2,point);
        const receipts=db.prepare('SELECT mutation FROM client_receipts').all();
        assert.equal(receipts.length,resolved?1:0,point);
        if(resolved)assert.equal((await client.receipt(receipts[0].mutation)).published,'published',point);
      }finally{db.close()}
      if(resolved)await assert.rejects(answer(client,reviewed,'delete'),{code:'not_found'});
      else{
        await assert.rejects(answer(client,row,'delete'),changed);
        await (await answer(client,reviewed,'take_theirs')).published;
      }
      assert.equal(f.read('a.md'),accepted,point);
      await next.close();
    }
  });
}
