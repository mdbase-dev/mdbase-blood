import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
import {wasmReplicas} from 'mdbase-blood/replica-session';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
import {parse,wasmEngine} from '../lib/engine.mjs';

const which=process.env.MDBASE_REPLICA_BUILD??'mdbase';
const bytes=readFileSync('build/'+which+'.wasm');
const portable=await wasmEngine(bytes),wasm=await wasmReplicas(bytes);
const native={
  openReplica:args=>openReplica({...args,backend:'native',executable:'build/'+which}),
  openReplicaLog:args=>openReplicaLog({...args,backend:'native',executable:'build/'+which}),
};
const first='---\n# retain\ncount: 0\n---\nlist\n';
const base={collection:'journeys',initial:{files:{'A.md':first,'B.md':'See [[A]].\n'},
  body_cache:{max_entries:1,max_bytes:100}}};
const writer={...base,device:'field'};
const item=(id,path=id+'.md')=>({op:'create',id,path,document:id+'\n'});
const change=count=>({op:'update',id:'A.md',patch:{count}});
const move={op:'rename',id:'A.md',from:'A.md',to:'Moved.md',update_refs:true};
async function unchanged(peer,act,code) {
  const version=peer.version,text=await peer.serialize(),view=await peer.view();
  await assert.rejects(act(),{code});
  assert.equal(peer.version,version);
  assert.equal(await peer.serialize(),text);
  assert.deepEqual(await peer.view(),view);
}

for(const [label,local,remote] of [['native',native,wasm],['WASM',wasm,native]]) {
  test(label+' guarded writes, restored archives, projected queries and stale callers',async t=>{
    const a=await local.openReplica(writer),log=await remote.openReplicaLog(base);
    t.after(async()=>{await a.close();await log.close();});
    assert.equal(a.version,0);
    assert.deepEqual((await a.query({where:'count == 0'})).paths,['A.md']);
    const one=a.submit('observed',change(1),{ifVersion:0});
    const blocked=a.submit('competing',change(2),{ifVersion:0});
    await Promise.all([one,assert.rejects(blocked,{code:'concurrent_modification'})]);
    assert.equal(a.version,1);
    assert.equal(await a.receipt('competing'),undefined);
    assert.equal((await a.submit('observed',change(300))).state,'pending');
    assert.equal(a.version,1);
    assert.equal((await a.record('A.md')).frontmatter.count,1);
    assert.equal((await a.holder('A.md',{confirmed:true})).document,first);
    assert.deepEqual((await a.query({where:'count == 0'})).paths,[]);
    const before=await a.serialize();
    const preview=await a.plan({op:'rename',from:'A.md',to:'Next.md',update_refs:true});
    assert.equal(preview.valid,true);
    assert.equal(await a.serialize(),before);
    await unchanged(a,()=>a.serialize({ifVersion:0}),'concurrent_modification');
    await a.submit('move',move,{ifVersion:1});
    assert.equal((await a.lookup('Moved.md')).id,'A.md');
    assert.equal((await a.lookup('A.md')).path,'Moved.md');
    assert.equal((await a.record('B.md')).body,'See [[Moved]].\n');
    assert.equal((await a.record('Moved.md')).frontmatter.count,1);
    assert.deepEqual((await a.query({where:'count == 1'})).paths,['Moved.md']);
    const observed=await a.witness('observed');
    assert.equal(observed.receipt.state,'pending');
    assert.equal(observed.records[0].path,'A.md');
    assert.equal(observed.records[0].frontmatter.count,1);
    assert.equal(observed.records[0].confirmed_seq,0);
    await unchanged(a,()=>a.witness('not-there'),'not_found');
    const archive=await a.serialize();
    const b=await remote.openReplica({archive});
    t.after(()=>b.close());
    assert.equal(b.version,0);
    assert.deepEqual(await b.view(),await a.view());
    await b.sync(log,{limit:1});
    assert.equal(b.version,2);
    assert.equal(a.pending,2);
    await a.sync(log);
    assert.equal(a.version,3);
    assert.equal(await b.serialize(),await a.serialize());
    assert.equal((await log.record('B.md')).body,'See [[Moved]].\n');
    assert.equal((await a.receipt('move')).seq,2);
    const earlier=await a.witness('observed');
    assert.equal(earlier.receipt.seq,1);
    assert.deepEqual(earlier.records,[{...observed.records[0],confirmed_seq:1}]);
    assert.deepEqual(earlier.records,(await b.witness('observed')).records);
    assert.deepEqual(earlier.records,(await log.witness('observed')).records);
    assert.equal((await a.witness('move')).records[0].path,'Moved.md');
    await a.sync(log);
    assert.equal(a.version,3);
    assert.equal(log.version,2);
    assert.deepEqual((await a.query({where:'count == 1'})).paths,['Moved.md']);
    await assert.rejects(remote.openReplicaLog({archive}),{code:'wrong_endpoint'});
    await assert.rejects(local.openReplica({archive:await log.serialize()}),{code:'wrong_endpoint'});
    await assert.rejects(remote.openReplica({archive:archive.replace('field','elsewhere')}),{code:'invalid_archive'});
    await assert.rejects(remote.openReplica({archive,device:'new'}),TypeError);
    await a.close();await a.close();
    await assert.rejects(a.view(),/closed/);
  });

  test(label+' corruption at every page position preserves indexes, aliases, body retention and queue',async t=>{
    const a=await local.openReplica(writer),log=await local.openReplicaLog(base);
    t.after(async()=>{await a.close();await log.close();});
    const commands=[move,{op:'update',id:'A.md',body:'revised\n'},item('new','A.md'),
      {op:'update',id:'A.md',body:'third\n'},{op:'delete',id:'new'},change(87)];
    for(const [i,op] of commands.entries())assert.equal((await a.submit('change-'+i,op)).state,'pending');
    const {packet}=await a.offer();
    assert.equal(packet.entries.length,commands.length);
    const cached=await a.record('Moved.md');
    assert.equal(cached.frontmatter.count,87);
    for(let i=0;i<packet.entries.length;i++) {
      const bad=structuredClone(packet);
      bad.entries[i].result='incorrect';
      await unchanged(log,()=>log.append(bad),'replay_mismatch');
      await unchanged(a,()=>a.receive(bad),'replay_mismatch');
      assert.equal((await log.record('A.md')).body,'list\n');
      assert.deepEqual(await a.record('Moved.md'),cached);
      assert.equal((await a.holder('A.md',{confirmed:true})).path,'A.md');
      assert.equal((await a.receipt('change-'+i)).state,'pending');
    }
    assert.equal((await log.append(packet)).status,'applied');
    assert.equal((await log.append(packet)).status,'unchanged');
    assert.equal((await a.receive((await log.read(a.head,{limit:2})).packet)).receipts.length,2);
    assert.equal((await a.receive(packet)).receipts.length,4);
    assert.equal((await a.receive(packet)).status,'unchanged');
    assert.equal(a.pending,0);
    assert.equal((await a.deleted('new')).path,'A.md');
    const portablePeer=Replica.restore(portable,await a.serialize());
    const portableLog=ReplicaLog.restore(portable,await log.serialize());
    assert.deepEqual(await log.view(),portableLog.view());
    assert.deepEqual(await a.view(),portablePeer.view());
    assert.deepEqual((await a.view()).confirmed,(await log.view()).confirmed);
  });

  test(label+' local deferred batches wait for their accepted prefix and keep their source on refusal',async t=>{
    const a=await local.openReplica(writer),log=await remote.openReplicaLog(base);
    t.after(async()=>{await a.close();await log.close();});
    const winner=new Replica(portable,{...base,device:'winning'});
    await a.submit('first',item('First'));
    const ops=[item('Never'),item('My','Same.md')];
    await a.submit('attempt',ops);
    await a.submit('trailing',item('Trail'));
    assert.equal((await a.offer()).packet.entries.length,3);
    assert.equal((await a.lookup('Never.md')).id,'Never');
    winner.submit('winner',item('Their','Same.md'));
    await winner.sync(log);
    await a.receive((await log.read(a.head)).packet);
    assert.equal(await a.lookup('Never.md'),undefined);
    assert.equal((await a.lookup('Same.md')).id,'Their');
    assert.deepEqual(await a.view(),Replica.restore(portable,await a.serialize()).view());
    const packet=(await a.offer()).packet;
    assert.equal(packet.entries.length,1);
    await log.append(packet);
    assert.equal(a.pending,3);
    assert.equal((await a.receipt('attempt')).state,'pending');
    const accepted=await log.read(a.head);
    await a.receive(accepted.packet);
    const rev=a.version;
    const offer=await a.offer();
    assert.equal(a.version,rev+1);
    assert.deepEqual(offer.rejected.map(r=>r.mutation),['attempt']);
    assert.equal(offer.packet.entries.length,1);
    assert.deepEqual((await a.view()).rejections.attempt.request.mutation.ops,ops);
    await a.sync(log);
    assert.equal((await a.receipt('attempt')).state,'rejected');
    assert.equal((await log.receipt('attempt')),undefined);
    assert.equal((await a.receipt('trailing')).seq,3);
    assert.equal((await log.lookup('Trail.md')).document,'Trail\n');
    assert.equal(await a.lookup('Never.md'),undefined);
    assert.deepEqual(await a.view(),Replica.restore(portable,await a.serialize()).view());
    await unchanged(a,()=>a.submit('winner',item('fresh')),'mutation_collision');
  });

  test(label+' attachment descriptors preserve the unsigned 64-bit size through every endpoint',async t=>{
    const peer=await local.openReplica(writer),log=await remote.openReplicaLog(base);
    t.after(async()=>{await peer.close();await log.close();});
    const attachment=parse(readFileSync('examples/files.json','utf8')).mutations[1].ops[0];
    attachment.content.size=18446744073709551615n;
    const api=new Replica(portable,writer);
    for(const writer of [api,peer]) {
      const receipt=await writer.submit('put',attachment,{clock_ms:42});
      assert.equal(receipt.state,'pending');
    }
    assert.deepEqual(await peer.offer(),api.offer());
    await peer.sync(log);
    await api.sync(log);
    assert.deepEqual(api.view(),await peer.view());
    assert.equal((await log.holder(attachment.id)).content.size,attachment.content.size);
    const restored=await remote.openReplica({archive:await peer.serialize()});
    t.after(()=>restored.close());
    assert.equal((await restored.holder(attachment.id)).content.size,attachment.content.size);
    assert.equal(Replica.restore(portable,await restored.serialize()).serialize(),api.serialize());
    await assert.rejects(peer.submit('too-large',{...attachment,content:{...attachment.content,size:1n<<64n}}),RangeError);
  });

  test(label+' repeated requests with exact numbers survive 150 offline edits, paging and lost reply',async t=>{
    const a=await local.openReplica(writer),log=await remote.openReplicaLog(base);
    t.after(async()=>{await a.close();await log.close();});
    const n=150;
    for(let i=0;i<n;i++) {
      const key=['constructor','__proto__','toString'][i]??String(i);
      const result=await a.submit(key,change(9223372036854775807n-BigInt(i)));
      assert.equal(result.state,'pending');
    }
    const before=await a.serialize();
    const stable=Replica.restore(portable,before);
    for(const limit of [1,64,18,63,5]) {
      assert.deepEqual(await a.offer({limit}),stable.offer({limit}));
      assert.equal(a.version,n);
    }
    assert.deepEqual(await a.view(),stable.view());
    assert.equal((await a.record('A.md')).frontmatter.count,9223372036854775807n-BigInt(n-1));
    await assert.rejects(a.sync(log,{limit:23,rounds:1}),{code:'round_limit'});
    assert.equal(log.head.seq,23);
    assert.equal(await a.serialize(),before);
    const report=await a.sync(log,{limit:17});
    assert.equal(report.receipts.length,n);
    assert.equal((await a.receipt('__proto__')).seq,2);
    assert.equal((await log.receipt('constructor')).seq,1);
    assert.equal((await a.receipt(String(n-1))).seq,n);
    assert.equal(a.pending,0);
    assert.deepEqual(await a.view(),Replica.restore(portable,await a.serialize()).view());
    assert.equal((await log.view()).confirmed.files['A.md'],(await a.holder('A.md')).document);
    assert.equal(parse(await log.serialize()).entries.length,n);
  });
}
