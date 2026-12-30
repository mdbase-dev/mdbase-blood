import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {nativeEngine} from '../lib/native.mjs';
import {wasmEngine,parse,stringify} from '../lib/engine.mjs';
import {Replica,ReplicaLog,ReplicaError} from 'mdbase-blood/replica';

const which=process.env.MDBASE_REPLICA_BUILD??'mdbase';
const wasm=await wasmEngine(readFileSync('build/'+which+'.wasm')),native=nativeEngine('build/'+which);
const hash=v=>'sha256:'+createHash('sha256').update(v).digest('hex');
const seed='---\ntitle: Walk\n---\none\ntwo\nthree\n';
const id='walk',path='Walk.md',base={document:seed,path};
const initial={files:{[path]:seed,'Trip.md':'[[Walk]]\n'},ids:{walk:path,trip:'Trip.md'}};
const edits=document=>({id,op:'document',base,new:{path,document}});
const add=(id,path=id+'.md',document=id+'\n')=>({id,path,op:'create',document});
function rejectAtomic(peer,action,code){
  const before=peer.serialize();
  assert.throws(action,{name:'ReplicaError',code});
  assert.equal(peer.serialize(),before);
}
const session=(a,b,init=initial)=>{
  const options={collection:'hikes',initial:init};
  return {a:new Replica(a,{...options,device:'north'}),b:new Replica(b,{...options,device:'south'}),
    log:new ReplicaLog(b,options)};
};

for(const [name,engine,other] of [['WASM to native',wasm,native],['native to WASM',native,wasm]]) {
  test(name+' lose the commit reply, restart both ends and retry against an advanced log',async()=>{
    const {a,b,log}=session(engine,other);
    const first=a.submit('a1',{op:'rename',id,from:path,to:'Creek.md',update_refs:true});
    assert.equal(first.state,'pending');
    const old=a.view();
    assert.equal(old.confirmed.files['Trip.md'],'[[Walk]]\n');
    assert.equal(old.visible.files['Trip.md'],'[[Creek]]\n');
    assert.equal(old.pending_records.trip,'a1');
    const {packet}=a.offer();
    await assert.rejects(a.sync({read:log.read.bind(log),async append(batch){
      assert.deepEqual(batch,packet);
      assert.equal(log.append(batch).status,'applied');
      throw Error('reply lost');
    }}),/reply lost/);
    assert.equal(a.pending,1);
    const recovered=Replica.restore(other,a.serialize());
    const remote=ReplicaLog.restore(engine,log.serialize());
    b.submit('b1',add('b'));
    await b.sync(remote);
    assert.equal(b.head.seq,2);
    assert.equal(remote.append(packet).status,'unchanged');
    const report=await recovered.sync(remote,{limit:1});
    assert.equal(report.receipts.length,2);
    assert.equal(report.pending,0);
    assert.equal(report.rounds,2);
    assert.equal(report.receipts[0].status,'applied');
    assert.equal(report.receipts[1].status,undefined);
    assert.equal(b.receipt('a1').status,undefined);
    assert.equal(recovered.receipt('a1').seq,1);
    assert.deepEqual(b.view().confirmed,recovered.view().visible);
    assert.equal(recovered.submit('a1',add('unexpected')).seq,1);
    assert.equal(recovered.pending,0);
    assert.equal(recovered.view().visible.files['unexpected.md'],undefined);
    assert.equal(recovered.receipt('missing'),undefined);
  });

  test(name+' rebase after a stale proposal and report exactly one receipt per confirmed entry',async()=>{
    const {a,b,log}=session(engine,other);
    a.submit('a',add('a'));
    b.submit('b',add('b'));
    let once;
    const racing={read:log.read.bind(log),append:async packet=>{
      if(!once){once=true;await b.sync(log);}
      return log.append(packet);
    }};
    const report=await a.sync(racing);
    assert.equal(report.raced,1);
    assert.deepEqual(report.receipts.map(r=>r.mutation),['b','a']);
    await b.sync(log);
    assert.deepEqual(a.view().visible,b.view().confirmed);
    assert.deepEqual(a.head,log.head);
    assert.equal(a.head.seq,2);
    assert.equal(a.pending,0);
    const failed=new AbortController();failed.abort();
    await assert.rejects(a.sync(log,{signal:failed.signal}),{name:'AbortError'});
  });

  test(name+' roll back every op of a deferred batch after the second creates a collision',async()=>{
    const {a,b,log}=session(engine,other);
    b.submit('p',add('prior'));
    b.submit('batch',[add('never'),add('winner','Clash.md')]);
    b.submit('later',add('later'));
    assert.equal(b.view().visible.ids.never,'never.md');
    a.submit('x',add('x','Clash.md'));
    await a.sync(log);
    b.receive(log.read(b.head).packet);
    const rebased=b.view();
    assert.equal(rebased.deferred.length,1);
    assert.equal(rebased.deferred[0].problem.code,'conflict');
    assert.equal(rebased.visible.ids.never,undefined);
    assert.equal(rebased.visible.ids.later,'later.md');
    const {packet,rejected}=b.offer();
    assert.deepEqual(packet.entries.map(e=>e.request.id),['p']);
    assert.deepEqual(rejected,[]);
    const next=await b.sync(log);
    assert.equal(b.receipt('batch').problem.reason,'path_taken');
    assert.deepEqual(next.receipts.map(r=>r.mutation),['p','batch','later']);
    assert.equal(b.pending,0);
    assert.equal(b.head.seq,3);
    await a.sync(log);
    assert.equal(a.receipt('batch'),undefined);
    assert.equal(a.view().confirmed.files['Clash.md'],'x\n');
    assert.deepEqual(a.view().visible,b.view().visible);
    const reopened=Replica.restore(other,b.serialize());
    assert.deepEqual(reopened.view().rejections.batch.request.mutation.ops,[add('never'),add('winner','Clash.md')]);
    assert.deepEqual(log.view().rejections,{});
    assert.deepEqual(a.view().rejections,{});
    assert.equal(reopened.submit('batch',add('new')).state,'rejected');
    assert.equal(reopened.pending,0);
  });

  test(name+' capture and retain a body token after eviction from a one-entry window',async()=>{
    const {a,b,log}=session(engine,other,{...initial,body_cache:{max_entries:1,max_bytes:200}});
    const source='one\ntwo\nthree\n';
    b.submit('last',{op:'update',id,body:source.replace('three','finish'),body_base:hash(source)});
    const later=Replica.restore(engine,b.serialize());
    assert.equal(later.offer().packet.entries[0].request.mutation.ops[0].body_base_text,source);
    a.submit('first',{op:'update',id,body:source.replace('one','begin')});
    a.submit('second',{op:'update',id,body:source.replace('one','start')});
    await a.sync(log);
    await later.sync(log);
    await a.sync(log);
    assert.equal(later.receipt('last').status,'merged');
    assert.equal(a.view().visible.files[path],seed.replace('one','start').replace('three','finish'));
    assert.deepEqual(a.view().confirmed,later.view().visible);
    assert.equal(a.view().visible.body_cache.oldest_first.length,1);
  });

  test(name+' preserve the two sides of a conflict until an explicit logged dismissal',async()=>{
    const {a,b,log}=session(engine,other);
    a.submit('blue',edits(seed.replace('Walk','Blue')));
    b.submit('red',edits(seed.replace('Walk','Red')));
    await a.sync(log);await b.sync(log);await a.sync(log);
    const {conflicts}=a.view();
    assert.deepEqual(conflicts,b.view().conflicts);
    assert.equal(conflicts.length,1);
    assert.deepEqual(conflicts[0].conflict,{id,kind:'field',field:'title',
      kept:{value:'Blue'},lost:{value:'Red'},base:{value:'Walk'}});
    assert.equal(b.receipt('red').status,'conflicted');
    const reopened=Replica.restore(engine,b.serialize());
    reopened.submit('resolve',[{op:'update',id,patch:{title:'Red and Blue'}},
      {op:'conflict_dismiss',mutation:'red',id}]);
    await reopened.sync(log);await a.sync(log);
    assert.deepEqual(a.view().conflicts,[]);
    assert.deepEqual(reopened.view().conflicts,[]);
    assert.equal(reopened.receipt('red').conflicts[0].lost.value,'Red');
    assert.match(a.view().confirmed.files[path],/title: Red and Blue/);
  });

  test(name+' reject altered decisions, forks, gaps and reused identifiers without advancing',async()=>{
    const {a,b,log}=session(engine,other);
    a.submit('first',add('a'));a.submit('second',add('b'));
    const {packet}=a.offer();
    const corrupt=structuredClone(packet);
    corrupt.entries[1].result=hash('other');
    rejectAtomic(log,()=>log.append(corrupt),'replay_mismatch');
    rejectAtomic(b,()=>b.receive(corrupt),'replay_mismatch');
    const reversed=structuredClone(packet);
    reversed.entries.reverse();
    rejectAtomic(log,()=>log.append(reversed),'wrong_predecessor');
    const invalid=structuredClone(packet);
    invalid.entries[1].request.mutation.stage='resurrect';
    rejectAtomic(b,()=>b.receive(invalid),'invalid_request');
    rejectAtomic(b,()=>b.receive({...packet,collection:'x'}),'wrong_collection');
    rejectAtomic(b,()=>b.receive({...packet,entries:Array(65).fill(packet.entries[0])}),'invalid_request');
    const otherLog=new ReplicaLog(engine,{collection:'hikes',initial:{files:{}}});
    rejectAtomic(otherLog,()=>otherLog.append(packet),'diverged');
    log.append(packet);
    assert.equal(b.receive(log.read(b.head,{limit:1}).packet).receipts.length,1);
    assert.equal(b.receive(packet).receipts.length,1);
    assert.equal(b.receive(packet).status,'unchanged');
    rejectAtomic(b,()=>b.receive(corrupt),'diverged');
    rejectAtomic(b,()=>b.submit('first',add('c')),'mutation_collision');
    const otherClient=new Replica(other,{device:'c',collection:'hikes',initial});
    otherClient.submit('first',add('c'));
    rejectAtomic(otherClient,()=>otherClient.receive(packet),'mutation_collision');
    const altered=parse(log.serialize());altered.entries[0].request.origin='wrong';
    assert.throws(()=>ReplicaLog.restore(engine,stringify(altered)),{code:'invalid_archive'});
    assert.throws(()=>Replica.restore(engine,log.serialize()),{code:'wrong_endpoint'});
    assert.throws(()=>ReplicaLog.restore(other,b.serialize()),{code:'wrong_endpoint'});
  });

  test(name+' paged restarts, bounded sync and lossless field values',async()=>{
    const {a,b,log}=session(engine,other);
    const body={op:'update',id,patch:{counter:9223372036854775807n}};
    a.submit('constructor',body);
    a.submit('__proto__',add('toString'));
    a.submit('3',add('3'));
    assert.equal(a.pending,3);
    await assert.rejects(a.sync(log,{limit:1,rounds:1}),e=>e instanceof ReplicaError&&e.code==='round_limit');
    assert.equal(log.head.seq,1);
    assert.equal(a.pending,3);
    const restored=Replica.restore(other,a.serialize());
    await restored.sync(log,{limit:1});await b.sync(log);
    assert.equal(b.head.seq,3);
    assert.equal(b.receipt('constructor').seq,1);
    assert.equal(b.receipt('__proto__').seq,2);
    assert.match(b.view().visible.files[path],/9223372036854775807/);
    assert.equal(b.view().visible.files['toString.md'],'toString\n');
    assert.deepEqual(restored.view().confirmed,b.view().visible);
    assert.equal(restored.view().latest.walk,1);
    assert.throws(()=>b.offer({limit:0}),{code:'invalid_request'});
  });
}
