import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {openEmbedded} from 'mdbase-blood/embedded';
import {loadEngine,openReplicaLog} from 'mdbase-blood/node';
import {packBackup,zipBackup} from 'mdbase-blood/backup';

const host=openEmbedded();
const files={'A.md':'---\npriority: 7\n---\nOld\n','B.md':'[[A]]\n'};
const query={where:'priority == 7'};
if(!isMainThread){
  // Leave a live session behind to test worker teardown before finalizers.
  const owned=await host.openSession({[workerData]:'---\npriority: 7\n---\nHello\n'});
  globalThis.keep=owned;
  parentPort.postMessage((await owned.query(query)).paths);
}else{
  test('unmodified replay envelopes, including a reply larger than the first output buffer',async()=>{
    const wasm=await loadEngine();
    const row={op:'collection',files,operations:Array.from({length:50},()=>({op:'read',path:'A.md'}))};
    const payload=JSON.stringify(row);
    const actual=host.engine.replay(payload);
    assert.ok(actual.length>Buffer.byteLength(payload)+4096);
    assert.deepEqual(Buffer.from(actual),Buffer.from(wasm.replay(payload)));
    assert.deepEqual(host.engine(row),wasm(row));
    assert.deepEqual(host.engine.batch([row,row]),wasm.batch([row,row]));
  });

  test('a write is executed once with a large readback, and two sessions keep separate versions',async t=>{
    const a=await host.openSession(files),b=await host.openSession(files);
    t.after(async()=>{await a.close();await b.close();});
    const doc='a'.repeat(1024*1024-80);
    const version=a.version;
    const results=await Promise.all([a.sync({'Large.md':doc},{ifVersion:version}),
      a.sync({'Lost.md':'no'},{ifVersion:version})]);
    assert.deepEqual(results.map(r=>r.valid),[true,false]);
    assert.equal(a.version,version+1);
    assert.equal(b.version,version);
    assert.deepEqual(await b.snapshot(),files);
    assert.deepEqual(await a.snapshot(),{...files,'Large.md':doc});
    assert.deepEqual((await a.query(query)).paths,['A.md']);
    await a.close();await a.close();
    await assert.rejects(()=>a.query(query),/closed/);
    assert.deepEqual((await b.query(query)).paths,['A.md']);
  });

  test('an in-process peer confirms with Wasm, then exports the identical history and ZIP',async t=>{
    const options={collection:'books',initial:{files}};
    const peer=await host.openReplica({...options,device:'a'});
    const server=await openReplicaLog({...options,backend:'wasm'});
    t.after(async()=>{await peer.close();await server.close();});
    const op={op:'update',id:'A.md',body:'New\n'};
    await peer.submit('edit',op);
    await peer.sync(server);
    assert.equal((await peer.receipt('edit')).state,'confirmed');
    const log=await host.openReplicaLog({archive:await server.serialize()});
    t.after(()=>log.close());
    assert.deepEqual(await log.view(),await server.view());
    const backup=await packBackup(host.engine,log);
    assert.deepEqual(Buffer.from(host.zipBackup(backup)),
      Buffer.from(await zipBackup(readFileSync('build/mdbase.wasm'),backup)));
    backup[0]^=1;
    assert.throws(()=>host.zipBackup(backup),{code:'ERR_MDBASE'});
    const history=await host.openHistory({files});
    t.after(()=>history.close());
    const policy={source:'api',stage:'submit',details:true,clock_ms:1767225600000,seed:'00'.repeat(32)};
    const preview=await history.preview([op],policy);
    assert.deepEqual(await history.append([op],policy),preview);
    assert.match((await history.checkpoint()).files['A.md'],/New\n$/);
  });

  test('two fresh workers can exit with live handles and leave the parent intact',async t=>{
    const keep=await host.openSession(files);
    t.after(()=>keep.close());
    for(const path of ['one.md','two.md']){
      const result=await new Promise((resolve,reject)=>{
        const worker=new Worker(new URL(import.meta.url),{workerData:path});
        let row;
        worker.on('message',message=>{row=message;});
        worker.on('error',reject);
        worker.on('exit',code=>code?reject(Error('worker exited '+code)):resolve(row));
      });
      assert.deepEqual(result,[path]);
      assert.deepEqual(await keep.snapshot(),files);
    }
  });

  test('raw Node interface refuses unowned handles, mutable shared input and detached bytes',()=>{
    const raw=createRequire(import.meta.url)('../build/mdbase-engine.node');
    const bytes=Buffer.from('{}');
    const h=raw.open();
    assert.throws(()=>raw.command({},bytes),TypeError);
    for(const value of [0n,0,null,undefined,Symbol('test'),'data',Object.create(null),()=>{},true]){
      assert.throws(()=>raw.close(value),TypeError);
      assert.throws(()=>raw.command(h,value),TypeError);
      assert.throws(()=>raw.replay(value),TypeError);
    }
    assert.throws(()=>raw.replay(new Uint8Array(new SharedArrayBuffer(4))),TypeError);
    const detached=new Uint8Array(6);
    structuredClone(detached,{transfer:[detached.buffer]});
    assert.throws(()=>raw.replay(detached),TypeError);
    assert.throws(()=>raw.replay(new Uint32Array(1)),TypeError);
    assert.throws(()=>raw.replay(Buffer.from([255])),{code:'ERR_MDBASE'});
    raw.close(h);raw.close(h);
    assert.throws(()=>raw.command(h,bytes),/closed/);
  });
}
