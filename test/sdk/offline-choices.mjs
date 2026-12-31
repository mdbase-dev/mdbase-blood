import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine} from '../../lib/node.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {ReplicaFolder} from '../../lib/replica-folder.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const changed={code:'conflict',reason:'hold_changed'};
const path='Claim.md';
const create=(id,body,pathName=path)=>({op:'create',id,path:pathName,body});

async function fixture(t,engine,batch=false,first='First'){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','sdk-choice-'));
  const file=join(dir,path);
  const options={collection:sdk.uuidv7(),initial:{files:{}}};
  const log=new ReplicaLog(engine,options);
  const winner=new Replica(engine,{...options,device:'author'});
  let folder=ReplicaFolder.create(engine,dir,{...options,device:'reader'});
  let host,client;
  t.after(async()=>{
    try{
      await client?.close();
      await host?.close();
      folder.close();
    }finally{rmSync(dir,{recursive:true,force:true})}
  });
  winner.submit('first',create('book',first));
  const ops=[create('draft','Local')];
  if(batch)ops.push(create('second','Other local','Other.md'));
  folder.submit('second',ops,{clock_ms:12345});
  await winner.sync(log);
  await folder.sync(log);
  host=await openSdkHost(sdk,engine,folder,{log,online:false});
  client=await host.client();
  const [row]=await client.listHolds();
  assert.equal(row.mine,'Local');
  assert.equal(row.theirs,first);
  assert.equal(row.since,12345);
  async function reopen(otherEngine){
    await client.close();
    await host.close();
    folder.close();
    folder=ReplicaFolder.open(otherEngine,dir);
    host=await openSdkHost(sdk,otherEngine,folder,{log,online:false});
    client=await host.client();
    return {client,host,folder};
  }
  return {client,winner,dir,log,host,folder,row,file,reopen};
}

for(const backend of (process.env.MDBASE_SDK_BACKENDS??'wasm native').split(' ')){
  const engine=await loadEngine(backend);
  for(const how of ['keep_mine','take_theirs','use','delete','keep_both']){
    test(backend+' resolves an offline draft from the reviewed SDK hold with '+how,{timeout:60000},async t=>{
      const {client:c,host,folder,row,log,winner}=await fixture(t,engine);
      const choice=shown=>c.resolveHold(shown,how,how==='use'?'Chosen':undefined);
      await assert.rejects(choice({...row,theirs:'Unseen'}),changed);
      assert.deepEqual(await c.listHolds(),[row]);
      const write=await choice(row);
      assert.equal(write.receipt.state,how==='take_theirs'?'confirmed':'pending');
      assert.deepEqual(await c.listHolds(),[]);
      const pending=await choice(row);
      assert.deepEqual(pending.receipt,write.receipt);
      await assert.rejects(choice(row.id),{code:'not_found'});
      await assert.rejects(choice({...row,theirs:'Unseen'}),{code:'not_found'});
      await assert.rejects(c.resolveHold(row,'use','different text'),{code:'not_found'});
      const final=write.confirmed;
      await host.sync();
      assert.equal((await final).state,'confirmed');
      const again=await choice(row);
      assert.equal(again.receipt.state,'confirmed');
      assert.equal(again.receipt.mutation,write.receipt.mutation);
      assert.equal((await pending.confirmed).state,'confirmed');
      assert.equal(folder.receipt('second').state,'rejected');
      assert.equal(log.head.seq,how==='take_theirs'?1:2);
      await winner.sync(log);
      assert.deepEqual(folder.view().visible,winner.view().visible);
      assert.deepEqual(folder.view().dirty,[]);
      const files=winner.view().visible.files;
      if(how==='delete')assert.deepEqual(files,{});
      else{
        assert.equal(files[path],how==='keep_mine'?'Local':how==='use'?'Chosen':'First');
        if(how==='keep_both')assert.deepEqual(Object.values(files).sort(),['First','Local']);
      }
    });
  }

  for(const choice of ['take_theirs','use']){
    test(backend+' retries a guarded '+choice+' after reopening the checkout on the other engine',{timeout:60000},async t=>{
      const {client,row,file,reopen,log}=await fixture(t,engine);
      const answer=c=>c.resolveHold(row,choice,choice==='use'?'Reconciled':undefined);
      const first=await answer(client);
      first.confirmed.catch(()=>{});
      const key=first.receipt.mutation;
      const other=await loadEngine(backend==='wasm'?'native':'wasm');
      const second=await reopen(other);
      const retry=await answer(second.client);
      assert.equal(retry.receipt.mutation,key);
      assert.equal(second.folder.pending,choice==='use'?1:0);
      await second.host.sync();
      assert.equal((await retry.confirmed).state,'confirmed');
      const {client:last}=await reopen(engine);
      writeFileSync(file,'Saved after the review');
      const after=await answer(last);
      assert.equal(after.receipt.mutation,key);
      assert.equal(after.receipt.state,'confirmed');
      assert.equal(readFileSync(file,'utf8'),'Saved after the review');
      assert.equal(log.head.seq,choice==='use'?2:1);
    });
  }
  test(backend+' refuses a changed remote or dirty local draft without discarding either copy',{timeout:60000},async t=>{
    const {client:c,host,winner,row,log,file,folder}=await fixture(t,engine);
    writeFileSync(file,'New outside bytes');
    await assert.rejects(c.resolveHold(row,'delete'),changed);
    assert.equal(readFileSync(file,'utf8'),'New outside bytes');
    writeFileSync(file,row.mine);
    winner.submit('amend',{op:'document',id:'book',base:{path,document:'First'},new:{path,document:'Newer'}});
    await winner.sync(log);
    await host.sync();
    await assert.rejects(c.resolveHold(row,'keep_mine'),changed);
    const [latest]=await c.listHolds();
    assert.equal(latest.theirs,'Newer');
    assert.equal(latest.id,row.id);
    const local=await c.resolveHold(latest,'take_theirs');
    assert.equal(local.receipt.state,'confirmed');
    assert.equal(readFileSync(file,'utf8'),'Newer');
    assert.equal(folder.pending,0);
  });

  test(backend+' checks the reviewed revision at the log even after a second offline save',{timeout:60000},async t=>{
    // A normal three-way merge would succeed. For a review the user
    // chose an exact version, so require a fresh decision here.
    const first='top\nmiddle\nlast\n';
    const mine='top\nmiddle\nMy revised draft\n';
    const theirs='Remote update\nmiddle\nlast\n';
    const {client:c,winner,host,folder,log,file,row}=await fixture(t,engine,false,first);
    const updates=[];
    const stop=c.onHolds(holds=>updates.push(holds));
    t.after(stop);
    const retry=await c.resolveHold(row,'use',mine);
    const rejected=assert.rejects(retry.confirmed,{code:'conflict',reason:'revision'});
    assert.equal(retry.receipt.state,'pending');
    assert.equal(readFileSync(file,'utf8'),mine);
    winner.submit('remote-save',{op:'document',id:'book',base:{path,document:first},new:{path,document:theirs}});
    await winner.sync(log);
    await host.sync();
    await rejected;
    const retryAfterReject=await c.resolveHold(row,'use',mine);
    assert.equal(retryAfterReject.receipt.state,'rejected');
    assert.equal(retryAfterReject.receipt.mutation,retry.receipt.mutation);
    await assert.rejects(retryAfterReject.confirmed,{code:'conflict',reason:'revision'});
    const [next]=await c.listHolds();
    assert.notEqual(next.id,row.id);
    assert.equal(next.base,first);
    assert.equal(next.mine,mine);
    assert.equal(next.theirs,theirs);
    assert.equal(readFileSync(file,'utf8'),next.mine);
    assert.deepEqual(updates.at(-1),[next]);
    assert.ok(updates.some(list=>!list.length));
    assert.equal(folder.pending,0);
    const merged=await c.resolveHold(next,'keep_both');
    await host.sync();
    await merged.confirmed;
    assert.deepEqual(updates.at(-1),[]);
    await winner.sync(log);
    assert.equal(log.head.seq,3);
    assert.deepEqual(Object.values(winner.view().visible.files).sort(),[next.mine,next.theirs].sort());
  });

  test(backend+' refuses to release another file from a single SDK choice',{timeout:60000},async t=>{
    const {client:c,row,folder,file}=await fixture(t,engine,true);
    const holds=await c.listHolds();
    assert.equal(holds.length,2);
    const extra=holds.find(h=>h.path==='Other.md');
    assert.equal(extra.reason,'conflict');
    assert.equal(extra.theirs,undefined);
    assert.equal(folder.view().record_holds.find(h=>h.path===extra.path).reason,'not_logged');
    await assert.rejects(c.resolveHold(row,'take_theirs'),{code:'conflict',reason:'incomplete_review'});
    assert.equal(readFileSync(file,'utf8'),'Local');
    assert.equal(folder.view().held.length,1);
    assert.equal(folder.pending,0);
  });
}
