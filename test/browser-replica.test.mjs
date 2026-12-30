import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openBrowserReplicas} from 'mdbase-blood/browser';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
import {wasmReplicas} from 'mdbase-blood/replica-session';
import {hostedReplicas} from '../lib/saved-replica.mjs';
import {savedFixture} from './browser-store.mjs';

const bytes=readFileSync(process.env.MDBASE_DEV?'build/dev.wasm':'build/mdbase.wasm');
const factory=await wasmReplicas(bytes);
const fixture=t=>savedFixture(t,adapter=>hostedReplicas(factory,adapter));
const seed={collection:'hills',initial:{files:{'Note.md':'---\n# state\ncount: 0\n---\nField notes.\n','Map.md':'See [[Note]].\n'}}};
const device={...seed,device:'field'};
const edit=count=>({op:'update',id:'Note.md',patch:{count}});
const readCount=async peer=>(await peer.record('Note.md')).frontmatter.count;
const move={op:'rename',id:'Note.md',from:'Note.md',to:'Entry.md',update_refs:true};
const item=id=>({op:'create',path:'Claim.md',id,document:id+'\n'});
const conflict={code:'concurrent_modification'};

test('a queued reader cannot observe a change before the browser confirms it',async t=>{
  const {library,track,store,writes}=fixture(t);
  const peer=await track(library.create('Writing',device));
  const arrived=Promise.withResolvers(),release=Promise.withResolvers();
  store.suspend=async()=>{arrived.resolve();await release.promise;};
  const saved=peer.submit('local',edit(2));
  await arrived.promise;
  let answered=false;
  const after=readCount(peer).then(v=>{answered=true;return v;});
  assert.equal(peer.version,1);
  assert.equal(peer.pending,0);
  assert.equal(peer.info.seq,0);
  assert.equal(writes.length,1);
  const other=await track(library.open('Writing'));
  assert.equal(await readCount(other),0);
  assert.equal(answered,false);
  release.resolve();
  assert.equal((await saved).state,'pending');
  assert.equal(await after,2);
  assert.equal(peer.version,2);
  assert.equal(peer.pending,1);
  assert.deepEqual(writes.at(-1),{rows:['2'],removed:[]});
  assert.equal(await other.refresh(),true);
  assert.deepEqual(other.info,peer.info);
  assert.equal(await other.refresh(),false);
  assert.equal(await readCount(other),2);
});

test('stale peers cannot overwrite, erase or adopt a replacement after delete and recreate',async t=>{
  const {library,track}=fixture(t);
  const a=await track(library.create(' A ',device)),b=await track(library.open('A'));
  const prior=b.info;
  await a.submit('winner',edit(1),{ifVersion:a.version});
  await assert.rejects(b.submit('lost',edit(3)),conflict);
  assert.equal(await readCount(b),0);
  assert.equal(await b.receipt('lost'),undefined);
  assert.equal(b.pending,0);
  await assert.rejects(library.remove(prior),conflict);
  assert(await b.refresh());
  await assert.rejects(b.submit('stale',edit(4),{ifVersion:1}),conflict);
  assert.equal((await b.plan({op:'read',path:'Note.md'},{ifVersion:1})).error.code,conflict.code);
  assert.equal((await b.plan({op:'read',path:'Note.md'},{ifVersion:2n})).version,2);
  await assert.rejects(b.serialize({ifVersion:1}),conflict);
  const op=edit(7);
  const accepted=b.submit('later',op,{ifVersion:b.version});
  op.patch.count=9;
  await accepted;
  assert.equal(await readCount(b),7);
  await library.remove(b.info);
  const fresh=await track(library.create('A',device));
  assert.notEqual(fresh.info.id,prior.id);
  await assert.rejects(a.refresh(),conflict);
  await assert.rejects(b.submit('stale',edit(4)),conflict);
  assert.equal(await readCount(fresh),0);
  await assert.rejects(library.create('A',device),{code:'already_exists'});
  await assert.rejects(library.openLog('A'),{code:'wrong_endpoint'});
  await assert.rejects(library.create(' \n',device),TypeError);
});

test('storage interruption restores the last visible prefix for submit, append, readback and refusal',async t=>{
  const {library,track,store}=fixture(t);
  const a=await track(library.create('A',device)),b=await track(library.create('B',{...seed,device:'office'}));
  const log=await track(library.createLog('Order',seed));
  async function fail(peer,attempt) {
    const prior=peer.info,archive=await peer.serialize(),visible=await peer.view();
    store.suspend=()=>{throw new DOMException('Quota exhausted','QuotaExceededError');};
    await assert.rejects(attempt(),{name:'QuotaExceededError'});
    delete store.suspend;
    assert.deepEqual(peer.info,prior);
    assert.equal(await peer.serialize(),archive);
    assert.deepEqual(await peer.view(),visible);
  }
  await fail(a,()=>a.submit('mine',item('mine')));
  await a.submit('mine',item('mine'));
  await b.submit('theirs',item('theirs'));
  const offer=await a.offer();
  await fail(log,()=>log.append(offer.packet));
  await log.append(offer.packet);
  const page=await log.read(b.head);
  await fail(b,()=>b.receive(page.packet));
  await b.receive(page.packet);
  assert.equal((await b.view()).deferred.length,1);
  await fail(b,()=>b.offer());
  assert.equal((await b.offer()).rejected[0].mutation,'theirs');
  const reopened=await track(library.open('B'));
  assert.equal((await reopened.receipt('theirs')).state,'rejected');
  assert.deepEqual((await reopened.view()).rejections.theirs.request.mutation.ops,[item('theirs')]);
  assert.equal((await reopened.lookup('Claim.md')).document,'mine\n');
  assert.equal((await library.list()).length,3);
});

test('a browser log loses a reply, native recovers the captured archive, and browser verifies the combined history',async t=>{
  const {library,track,writes}=fixture(t);
  const a=await track(library.create('Field',device)),log=await track(library.createLog('Order',seed));
  const native=await track(openReplica({...seed,device:'office',backend:'native'}));
  await a.submit('counter',edit(9223372036854775807n));
  await a.submit('counter',edit(1));
  assert.equal(writes.length,3);
  await native.submit('rename',move);
  await native.sync(log);
  await assert.rejects(a.sync({read:log.read.bind(log),async append(packet){
    await log.append(packet);
    throw Error('lost reply');
  }}),/lost reply/);
  assert.equal(a.pending,1);
  assert.equal(a.head.seq,1);
  assert.equal(log.head.seq,2);
  const copy=await track(openReplica({archive:await a.serialize(),backend:'native'}));
  const server=await track(openReplicaLog({archive:await log.serialize(),backend:'native'}));
  await copy.sync(server);
  await native.sync(server);
  assert.equal((await copy.receipt('counter')).seq,2);
  assert.equal(server.head.seq,2);
  const reopened=await track(library.open('Field'));
  const stable=await track(library.openLog('Order'));
  await reopened.sync(stable);
  assert.deepEqual(await reopened.view(),await copy.view());
  assert.deepEqual((await reopened.view()).confirmed,(await native.view()).confirmed);
  assert.equal((await reopened.record('Entry.md')).frontmatter.count,9223372036854775807n);
  assert.equal((await reopened.record('Map.md')).body,'See [[Entry]].\n');
  const imported=await track(library.create('Imported',{archive:await copy.serialize()}));
  assert.equal(await imported.serialize(),await reopened.serialize());
});

test('a checkpoint atomically replaces 64 short rows and preserves version guards',async t=>{
  const {library,state,writes,track,store}=fixture(t);
  const peer=await track(library.create('Birds',device));
  for(let i=1;i<64;i++)await peer.submit(String(i),edit(i));
  assert.equal(peer.version,64);
  assert.equal(state.get('Birds').rows.length,64);
  const original=await peer.serialize();
  store.suspend=()=>{throw Error('aborted checkpoint');};
  await assert.rejects(peer.submit('64',edit(64)),/aborted checkpoint/);
  assert.equal(peer.version,64);
  assert.equal(await peer.serialize(),original);
  assert.equal(state.get('Birds').rows.length,64);
  delete store.suspend;
  const next=await peer.submit('64',edit(64),{ifVersion:64});
  assert.equal(next.state,'pending');
  assert.equal(writes.at(-1).removed.length,64);
  assert.equal(state.get('Birds').rows.length,1);
  assert.equal(state.get('Birds').rows[0].method,'archive');
  assert.equal(peer.info.base,65);
  const copy=await track(library.open('Birds'));
  assert.equal(copy.version,65);
  assert.equal(copy.pending,64);
  await copy.submit('65',edit(65),{ifVersion:65n});
  await peer.refresh();
  assert.equal(await readCount(peer),65);
  assert.equal(peer.version,66);
  assert.equal((await peer.plan({op:'read',path:'Note.md'})).version,66);
  assert.equal(await copy.serialize(),await peer.serialize());
  const service=await track(library.createLog('Log',seed));
  await peer.sync(service,{limit:13});
  const clean=await track(library.open('Birds'));
  assert.equal(clean.pending,0);
  assert.equal(clean.head.seq,65);
  assert.deepEqual(await clean.view(),await peer.view());
  assert.equal((await clean.receipt('65')).state,'confirmed');
});

test('reopening rejects altered data even after an apparently successful replay',async t=>{
  const {library,state,track}=fixture(t);
  const valid=await track(library.create('Field',device));
  await valid.submit('key',edit(1));
  await valid.submit('next',edit(2));
  const original=structuredClone(state.get('Field'));
  for(const change of [
    s=>{s.rows.find(row=>row.n===2).text=s.rows.find(row=>row.n===2).text.replace('"count":1','"count":3');},
    s=>{s.rows[0].id='other';},
    s=>{s.rows[0].method='close';},
    s=>{s.rows[0].n++;},
    s=>{s.rows.pop();},
    s=>{s.head.checksum='wrong';},
    s=>{s.head.bytes++;},
    s=>{s.head.pending--;},
    s=>{s.head.collection='other';},
    s=>{s.head.base=2;},
  ]){
    const clone=structuredClone(original);
    change(clone);
    assert.notDeepEqual(clone,original);
    state.set('Field',clone);
    await assert.rejects(library.open('Field'),{code:'damaged'});
  }
  state.set('Field',original);
  const copy=await track(library.open('Field'));
  assert.equal(await copy.serialize(),await valid.serialize());
});

test('guarded browser queues drain before close and require valid browser storage',async t=>{
  const {library,track}=fixture(t);
  const a=await track(library.create('Notes',device));
  const save=a.submit('x',edit(4));
  const closing=a.close();
  assert.equal((await save).state,'pending');
  await closing;
  await assert.rejects(a.view(),{code:'closed'});
  const fresh=await track(library.open('Notes'));
  assert.equal(await readCount(fresh),4);
  await fresh.close();
  library.close();
  await assert.rejects(library.open('Notes'),{code:'closed'});
  if(!globalThis.indexedDB)await assert.rejects(openBrowserReplicas(bytes),{code:'unavailable'});
});

test('remove peers and log together only if all three branches are current',async t=>{
  const {library,track}=fixture(t);
  const a=await track(library.create('Field',device));
  const b=await track(library.create('Desk',{...device,device:'desk'}));
  const log=await track(library.createLog('Log',seed));
  const prior=[a.info,b.info,log.info];
  await a.submit('a',edit(4));
  await a.sync(log);
  await assert.rejects(library.removeMany([b.info,a.info,prior[2]]),conflict);
  await assert.rejects(library.removeMany([b.info,a.info,b.info]),TypeError);
  assert.equal((await library.list()).length,3);
  await library.removeMany([a.info,b.info,log.info]);
  assert.deepEqual(await library.list(),[]);
});

test('a multi-page log import needs a matching prefix and commits once or not at all',async t=>{
  const {library,track,store,writes}=fixture(t);
  const target=await track(library.createLog('target',seed));
  const incoming=await track(factory.openReplicaLog(seed));
  const writer=await track(factory.openReplica(device));
  const before=await target.serialize();
  for(let i=1;i<=67;i++){
    assert.equal((await writer.submit('edit'+i,edit(i))).state,'pending');
    await writer.sync(incoming);
    if(i===1)await target.append((await incoming.read(target.head)).packet);
  }
  const archive=await incoming.serialize();
  const at=target.version,original=await target.serialize(),count=writes.length;
  assert.equal(target.head.seq,1);
  assert.equal(target.info.count,2);
  await assert.rejects(()=>target.extend(before),{code:'diverged'});
  await assert.rejects(()=>target.extend(archive.replace('edit67','changed')));
  await assert.rejects(()=>target.extend(archive,{ifVersion:at-1}),conflict);
  const unrelated=await track(factory.openReplicaLog({...seed,collection:'other'}));
  await assert.rejects(()=>unrelated.serialize().then(text=>target.extend(text)),{code:'wrong_collection'});
  const fork=await track(factory.openReplicaLog(seed));
  const author=await track(factory.openReplica({...device,device:'other'}));
  await author.submit('variant',edit(-1));
  await author.sync(fork);
  await assert.rejects(()=>fork.serialize().then(text=>target.extend(text)),{code:'diverged'});

  const stale=await track(library.openLog('target'));
  store.suspend=()=>{throw Error('quota');};
  await assert.rejects(()=>target.extend(archive),/quota/);
  assert.equal(await target.serialize(),original);
  assert.equal(writes.length,count);
  const ready=Promise.withResolvers(),resume=Promise.withResolvers();
  store.suspend=async()=>{ready.resolve();await resume.promise;};
  const pending=target.extend(archive,{ifVersion:at});
  await ready.promise;
  assert.equal(target.head.seq,1);
  assert.equal((await track(library.openLog('target'))).head.seq,1);
  resume.resolve();
  assert.deepEqual(await pending,{added:66,head:incoming.head});
  assert.equal(target.version,at+1);
  assert.equal(writes.length,count+1);
  assert.deepEqual(writes.at(-1),{rows:['3'],removed:['1','2']});
  assert.equal(target.info.count,1);
  await assert.rejects(()=>stale.extend(archive),conflict);
  assert.equal(await stale.refresh(),true);
  assert.equal(await stale.serialize(),archive);
  assert.equal((await target.extend(archive)).added,0);
  assert.equal(writes.length,count+1);
  await writer.submit('after',edit(68));
  await writer.sync(target);
  const reopened=await track(library.openLog('target'));
  assert.equal(reopened.head.seq,68);
  assert.equal(await readCount(reopened),68);
});
