import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {nativeEngine,openHistory,RecordHistory,wasmEngine,wasmHistories} from '../lib/node.mjs';
import {formatReply,parse,stringify} from '../lib/engine.mjs';
import {HistoryLog} from '../lib/history-log.mjs';
import {replayReceipts} from '../lib/resident-history.mjs';
import {openHistoryStore} from '../lib/store.mjs';
import {Replica,ReplicaLog} from '../lib/replica.mjs';

// Generated once with 8bc5d55. Recomputing these expectations from the
// current planner would miss a build that silently invalidates its own logs.
const read=name=>parse(readFileSync('test/fixtures/links-8bc5d55-'+name+'.json','utf8'));
const prior=read('log'),old=read('history'),local=read('local');
const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(binary+'.wasm'));
const endpoints=[
  {backend:'wasm',wasm,engine:await wasmEngine(wasm),open:await wasmHistories(wasm)},
  {backend:'native',executable:binary,engine:nativeEngine(binary),open:state=>openHistory(state,{backend:'native',executable:binary})},
];
const before='[[ /New |See]] [[/New]] [see](../New.md#here "book") [[\u00a0Notes/B.md\u00a0]]\n'+
  '![[ /Art/photo.png |200]] ![img](</Art/photo.png#x> "pic")\n';
const current='[[New|See]] [[New]] [see](../New.md#here) [[New.md]]\n'+
  '![[/Art/photo.png|200]] ![img](</Art/photo.png#x>)\n';
const preserved=before.replace('Notes/B.md','New.md');
const document=state=>state.files['Notes/A.md'];
const initial={collection:prior.collection,initial:prior.initial};
const move={op:'file_move',id:'f',from:'Art/photo.png',to:'More/photo.png',update_refs:true};
const changed=before.slice(0,before.indexOf('!'))+'![[/More/photo.png|200]] ![img](</More/photo.png#x>)\n';

for(const [i,{backend,engine,open}] of endpoints.entries()){
  const other=endpoints[1-i];
  test(backend+' checks historical digests on read but only accepts current proposals',async()=>{
    const log=ReplicaLog.restore(engine,formatReply(prior));
    assert.deepEqual(parse(log.serialize()),prior);
    assert.equal(log.witness('rename').records[0].path,'New.md');
    assert.equal(document(log.view().confirmed),before);
    const peer=new Replica(other.engine,{...initial,device:'phone'});
    const {packet}=log.read(peer.head);
    const service=new ReplicaLog(engine,initial);
    const head=service.head;
    assert.throws(()=>service.append(packet),{code:'replay_mismatch'});
    assert.deepEqual(service.head,head);
    const broken=structuredClone(packet);
    broken.entries.at(-1).result=broken.entries[0].result;
    const original=peer.serialize();
    assert.throws(()=>peer.receive(broken),{code:'replay_mismatch'});
    assert.equal(peer.serialize(),original);
    peer.receive(packet);
    assert.deepEqual(peer.head,log.head);
    assert.equal(document(peer.view().confirmed),before);
    assert.equal(peer.submit('again',move).state,'pending');
    await peer.sync(log);
    assert.equal(peer.receipt('again').state,'confirmed');
    assert.equal(document(peer.view().confirmed),changed);
    const reopened=ReplicaLog.restore(other.engine,log.serialize());
    assert.deepEqual(parse(reopened.serialize()).entries.slice(0,4),prior.entries);
    assert.equal(document(reopened.view().confirmed),changed);
    assert.equal(document(Replica.restore(engine,peer.serialize()).view().visible),changed);
  });
  test(backend+' reads local and synced receipt archives and keeps their spelling on disk',()=>{
    for(const fixture of [old,local]){
      const h=RecordHistory.replay(engine,fixture);
      assert.deepEqual(h.archive(),fixture);
      assert.equal(document(h.checkpoint()),fixture===old?before:
        before.replaceAll('Art/photo.png','final.png')+'![[/final.png]]\n');
      const bad=structuredClone(fixture);
      const rewrite=bad.entries[1].effects.find(e=>e.id==='a');
      rewrite.document=rewrite.document.replace(' "book"','');
      assert.throws(()=>RecordHistory.replay(engine,bad),/Receipt mismatch at mutation 1/);
      assert.equal(engine({op:'history_log',input:bad,archive:true}).error.code,'receipt_mismatch');
    }
    for(const [admission,expected] of [['local',preserved],['synced',current]]){
      const h=new RecordHistory(engine,old.initial,{admission});
      h.extend(old.mutations);
      assert.equal(document(h.checkpoint()),expected);
      const replay=RecordHistory.replay(other.engine,h.serialize());
      assert.deepEqual(replay.checkpoint(),h.checkpoint());
      assert.deepEqual(replay.archive(),h.archive());
      // Reopening uses the new host's policy for the next write.
      replay.extend([{ops:[move],source:'api',stage:'submit'}]);
      assert.equal(document(replay.checkpoint()).split('\n')[1],changed.split('\n')[1]);
    }
  });
  test(backend+' late failure unwinds the old aliases, rewrites, additions and retained bodies',async t=>{
    const state=structuredClone(old.initial);
    const text='Pinned text\n';
    state.body_cache.oldest_first=[{text,revision:'sha256:'+createHash('sha256').update(text).digest('hex')}];
    const session=await open(state);
    t.after(()=>session.close());
    const original=await session.checkpoint();
    const broken=structuredClone(old.entries);
    broken.at(-1).status='merged';
    const mismatch=e=>e.cause?.error?.code==='receipt_mismatch'&&e.cause.index===3;
    await assert.rejects(session[replayReceipts](old.mutations,broken),mismatch);
    assert.equal(session.version,0);
    assert.deepEqual(await session.checkpoint(),original);
    await session[replayReceipts](old.mutations,old.entries);
    assert.equal(document(await session.checkpoint()),before);
    assert.equal(session.version,4);
  });
  for(const [admission,fixture] of [['local',local],['synced',old]]){
    test(backend+' verifies old '+admission+' SQLite edits across a checkpoint and a new commit',async t=>{
      const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','old-links-'));
      t.after(()=>rmSync(dir,{recursive:true,force:true}));
      const path=join(dir,'history.sqlite');
      const log=new HistoryLog(path);
      try{
        log.initialize(formatReply(fixture.initial),admission);
        const request=stringify({op:'record_history',mutations:fixture.mutations});
        log.append(log.head(),'old',request,fixture.entries);
      }finally{log.close();}
      const store=await openHistoryStore(path,endpoints[i]);
      const count=fixture.entries.length;
      let checkpoint;
      try{
        assert.deepEqual(await store.verify(),{version:count,checkpoint:null,commits:1});
        const h=RecordHistory.replay(other.engine,fixture,{admission});
        assert.deepEqual(await store.checkpoint(),h.checkpoint());
        await store.saveCheckpoint();
        const op={...move,from:admission==='local'?'final.png':move.from};
        const request={ops:[op],source:'api',stage:'submit',clock_ms:92,details:true};
        await store.extend([request],{key:'next'});
        h.extend([request]);
        checkpoint=h.checkpoint();
        assert.deepEqual(await store.checkpoint(),checkpoint);
      }finally{await store.close();}
      const second=await openHistoryStore(path,other);
      try{
        assert.deepEqual(await second.verify(),{version:count+1,checkpoint:count,commits:2});
        assert.deepEqual(await second.checkpoint(),checkpoint);
      }finally{await second.close();}
    });
  }
}
