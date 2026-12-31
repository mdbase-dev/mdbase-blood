import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {loadEngine} from '../lib/node.mjs';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';

const native=await loadEngine('native'),wasm=await loadEngine();
const options={collection:'walking'},client={...options,device:'north'};
const add=id=>({id,op:'create',path:id+'.md',body:id+'\n'});
function files(t){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','persist-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return [join(dir,'client.sqlite'),join(dir,'log.sqlite')];
}
function racing(engine,action,interfere){
  let available=true;
  return args=>{
    const result=engine(args);
    if(args.action===action&&available){available=false;interfere();}
    return result;
  };
}

for(const [label,one,two] of [['native',native,wasm],['WASM',wasm,native]]) {
  test(label+' restart both durable endpoints after a missing append reply',async t=>{
    const [a,b]=files(t);
    const db=new StoredReplica(one,a,client);
    const source=new StoredReplicaLog(two,b,options);
    try {
      db.submit('task',add('a'));
      await assert.rejects(db.sync({read:source.read.bind(source),append:packet=>{
        const result=source.append(packet);
        assert.equal(result.status,'applied');
        throw Error('disconnect');
      }}),/disconnect/);
      assert.equal(db.pending,1);
      assert.equal(source.head.seq,1);
      assert.equal(db.head.seq,0);
    } finally {db.close();source.close();}
    assert.throws(()=>db.view(),{code:'closed_store'});
    const log=new StoredReplicaLog(one,b,options);
    const next=new StoredReplica(two,a,client);
    try {
      assert.equal(next.receipt('task').state,'pending');
      await next.sync(log);
      assert.equal(next.receipt('task').seq,1);
      assert.equal(next.pending,0);
      const report=await next.sync(log);
      assert.equal(report.receipts.length,0);
      assert.equal(log.generation,1);
      assert.equal(next.generation,2);
      const remote=ReplicaLog.restore(two,log.serialize());
      assert.deepEqual(remote.view().visible,next.view().confirmed);
      assert.equal(next.asCollection().read('a.md').body,'a\n');
    } finally {log.close();next.close();}
  });
  test(label+' retry a stale plan after a second handle changes the same queue',async t=>{
    const [file,server]=files(t);
    const second=new StoredReplica(two,file,client);
    const engine=racing(one,'submit',()=>{second.submit('b',add('b'));});
    const first=new StoredReplica(engine,file,client);
    const log=new StoredReplicaLog(two,server,options);
    try{
      first.submit('a',add('a'));
      assert.equal(first.generation,2);
      assert.equal(second.pending,2);
      assert.equal(first.serialize(),second.serialize());
      await second.sync(log);
      assert.equal(first.receipt('b').seq,1);
      assert.equal(first.receipt('a').seq,2);
      assert.equal(first.pending,0);
      assert.equal(first.submit('a',add('c')).state,'confirmed');
      assert.equal(first.generation,3);
      assert.equal(log.generation,1);
    }finally{first.close();second.close();log.close();}
  });
  test(label+' two log handles decide different proposals from the same head',async t=>{
    const [,file]=files(t);
    const peer=new Replica(one,client);
    const other=new Replica(two,{...client,device:'s'});
    peer.submit('a',add('a'));
    other.submit('b',add('b'));
    const rival=new StoredReplicaLog(two,file,options);
    const log=new StoredReplicaLog(racing(one,'append',()=>{
      assert.equal(rival.append(other.offer().packet).status,'applied');
    }),file,options);
    try{
      const answer=await peer.sync(log);
      assert.equal(answer.raced,1);
      assert.equal(log.generation,2);
      assert.equal(rival.head.seq,2);
      assert.equal(peer.receipt('a').seq,2);
      assert.equal(log.serialize(),rival.serialize());
      assert.equal(log.receipt('b').seq,1);
    }finally{log.close();rival.close();}
  });
  test(label+' refuse a different peer, seed or database and detect a missing interior row',async t=>{
    const [file,foreign]=files(t);
    const db=new StoredReplica(one,file,client);
    try{
      db.submit('a',add('a'));db.submit('b',add('b'));
      await db.sync(new ReplicaLog(two,options));
      const valid=db.serialize();
      assert.throws(()=>new StoredReplica(two,file,{...client,collection:'other'}),{code:'wrong_endpoint'});
      assert.throws(()=>new StoredReplica(two,file,{...client,device:'other'}),{code:'wrong_endpoint'});
      assert.throws(()=>new StoredReplicaLog(two,file,options),{code:'wrong_endpoint'});
      assert.throws(()=>new StoredReplica(two,file,{...client,initial:{files:{'a.md':'text'}}}),{code:'wrong_initial'});
      assert.equal(db.serialize(),valid);
      const stray=new DatabaseSync(foreign);
      try {
        stray.exec('CREATE TABLE notes (title TEXT)');
        assert.throws(()=>new StoredReplica(two,foreign,client),{code:'wrong_store'});
        assert.equal(stray.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n,1);
      } finally {stray.close();}
      const sql=new DatabaseSync(file);
      try {sql.exec('DELETE FROM mdb_replica_entry WHERE seq=1');}finally{sql.close();}
      assert.throws(()=>db.submit('c',add('c')),{code:'corrupt_store'});
      assert.throws(()=>new StoredReplica(two,file,client),{code:'corrupt_store'});
    }finally{db.close();}
  });
}

test('extend over two pages in one generation and reject an invalid or divergent replacement',async t=>{
  const [a,b]=files(t);
  assert.throws(()=>StoredReplicaLog.open(wasm,b),{code:'missing_store'});
  const source=new ReplicaLog(wasm,options),writer=new Replica(wasm,client);
  const peer=new StoredReplica(native,a,client);
  const target=new StoredReplicaLog(native,b,options);
  t.after(()=>{peer.close();target.close();});
  assert.throws(()=>StoredReplicaLog.open(wasm,a),{code:'wrong_endpoint'});
  const original=target.serialize(),start=target.head;
  for(let i=0;i<67;i++)writer.submit('move'+i,add('note'+i));
  await writer.sync(source);
  assert.throws(()=>target.extend(source.serialize().replace('note65','broken')),{code:'invalid_archive'});
  assert.throws(()=>target.extend(writer.serialize()),{code:'wrong_endpoint'});
  assert.equal(target.serialize(),original);
  assert.equal(target.generation,0);
  assert.deepEqual(target.extend(source.serialize()),{added:67,head:source.head});
  assert.equal(target.generation,1);
  assert.equal(target.extensionLength(start),67);
  assert.equal(target.extensionLength(source.head),0);
  assert.equal(target.extend(source.serialize()).added,0);
  assert.throws(()=>target.extend(original),{code:'diverged'});
  const fork=new ReplicaLog(wasm,options);
  await peer.submit('first',add('fork'));
  await peer.sync(fork);
  assert.throws(()=>target.extensionLength(fork.head),{code:'diverged'});
  assert.throws(()=>target.extend(fork.serialize()),{code:'diverged'});
  assert.equal(target.generation,1);
  target.close();
  const reloaded=StoredReplicaLog.open(wasm,b);
  try{
    assert.equal(reloaded.collection,options.collection);
    assert.equal(reloaded.serialize(),source.serialize());
    assert.equal(reloaded.generation,1);
  }finally{reloaded.close();}
});

test('competing commit between extension check and publication cannot be overwritten',async t=>{
  const [,file]=files(t);
  const first=new StoredReplicaLog(wasm,file,options),next=new ReplicaLog(wasm,options);
  const fork=new Replica(wasm,client),winner=new Replica(wasm,{...options,device:'south'});
  winner.submit('a',add('winner'));
  fork.submit('b',add('fork'));await fork.sync(next);
  const target=StoredReplicaLog.open(racing(native,'check_extension',()=>first.append(winner.offer().packet)),file);
  try{
    assert.throws(()=>target.extend(next.serialize()),{code:'diverged'});
    assert.equal(target.serialize(),first.serialize());
    assert.equal(target.generation,1);
    assert.equal(target.view().visible.files['winner.md'],'winner\n');
  }finally{target.close();first.close();}
});
