import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine} from '../../lib/node.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {SQLiteFileStore,StoredReplica,StoredReplicaLog} from '../../lib/replica-store.mjs';
import {MemoryFileStore,openSdkHost} from '../../lib/sdk.mjs';

const path='maps/River.JPG';
const initial={files:{'A.md':'Photo ![River](maps/River.JPG)\n'}};
const sample=new Uint8Array([25,4,128,190,0,255,177]);
const hash=x=>sdk.revisionOf(x);

for(const backend of (process.env.MDBASE_SDK_BACKENDS??'wasm native').split(' ')){
  const engine=await loadEngine(backend);
  const run=(name,work)=>test(backend+' '+name,{timeout:60000},async t=>{
    const handles=new Set();
    const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','file-test-'));
    const keep=h=>{handles.add(h);return h;};
    async function close(){
      for(const h of [...handles].reverse()){await h.close();handles.delete(h);}
    }
    t.after(async()=>{try{await close();}finally{rmSync(root,{recursive:true,force:true});}});
    const collection=sdk.uuidv7(),device=sdk.uuidv7();
    const options={initial,collection};
    async function open({runtime=engine,peer=new Replica(runtime,{...options,device}),
                         log=new ReplicaLog(runtime,options),online=true,files=new MemoryFileStore()}={}){
      const host=keep(await openSdkHost(sdk,runtime,peer,{log,online,files}));
      const client=keep(await host.client());
      return {peer,log,host,client,files:client.files,store:files};
    }
    await work({root,keep,close,collection,device,open,options});
  });

  run('persists file bytes before queueing, reconnects across engines and replays a lost upload reply',async ctx=>{
    const {root,keep,open,options,collection,device,close}=ctx;
    const db=join(root,'device.sqlite'),logPath=join(root,'log.sqlite'),storage=join(root,'files.sqlite');
    const file=await open({peer:keep(new StoredReplica(engine,db,{...options,device})),
      log:keep(new StoredReplicaLog(engine,logPath,options)),files:keep(new SQLiteFileStore(storage)),online:false});
    const mutationId=sdk.uuidv7();
    const upload=await file.files.upload(path,sample,{mutationId});
    const id=upload.fileId;
    assert.equal(upload.state,'pending');
    assert.equal((await file.files.get(id)).state,'pending_upload');
    assert.equal(file.log.head.seq,0);
    await close();

    const runtime=await loadEngine(backend==='wasm'?'native':'wasm');
    const restored=await open({runtime,peer:keep(StoredReplica.open(runtime,db,{device,collection})),
      log:keep(StoredReplicaLog.open(runtime,logPath)),files:keep(new SQLiteFileStore(storage)),online:false});
    const {client,files,host,log}=restored;
    const pending=await client.pendingWrites();
    assert.equal(pending.length,1);
    assert.equal(pending[0].ops[0].id,id);
    assert.equal(pending[0].ops[0].kind,'file_put');
    assert.equal(pending[0].ops[0].blob.plainHash,hash(sample));
    const replay=await files.upload(path,sample,{mutationId});
    assert.equal(replay.fileId,id);
    assert.deepEqual(await files.download(id),sample);
    assert.equal((await client.pendingWrites()).length,1);
    await host.sync();
    assert.equal((await replay.confirmed).seq,1);
    const record=await client.get({path:'A.md'},{include:{links:true}});
    assert.deepEqual(record.links[0].resolution,{kind:'file',target:id,path});
    const meta=await files.get(id);
    assert.equal(meta.mediaType,'image/jpeg');
    assert.equal(meta.contentProfile,'ordinary_blob');
    assert.equal(meta.state,'materialized');
    assert.equal((await (await files.move(meta,'Archive/Map.jpg',{updateRefs:true})).confirmed).seq,2);
    const moved=await client.get(record.id,{include:{body:true}});
    assert.equal(moved.body,'Photo ![River](Archive/Map.jpg)\n');
    const again=await files.upload(path,sample,{mutationId});
    assert.equal(again.fileId,id);
    assert.equal((await again.confirmed).seq,1);
    await assert.rejects(()=>files.upload(path,sample.slice(1),{mutationId}),{code:'conflict',reason:'mutation_collision'});
    assert.equal(log.head.seq,2);

    const peer=new Replica(engine,{...options,device:sdk.uuidv7()});
    const remote=await open({peer,log});
    await remote.host.sync();
    assert.equal((await remote.files.get(id)).state,'remote');
    await assert.rejects(()=>remote.files.download(id),{code:'unavailable',reason:'file_not_materialized'});
    remote.store.put(meta.digest,restored.store.get(meta.digest));
    assert.deepEqual(await remote.files.download(id),sample);
    assert.equal((await (await remote.files.delete(id)).confirmed).seq,3);
    await host.sync();
    await assert.rejects(()=>files.get(id),{code:'not_found'});
    assert.deepEqual(restored.store.get(meta.digest),sample,'older revisions are retained');
  });

  run('streams many chunks, enforces exact ranges, replaces by revision and rejects old reads',async({open})=>{
    const {files}=await open();
    const bytes=Uint8Array.from({length:5*1024*1024+503},(_,i)=>i%251);
    const progress=[];
    const upload=await files.upload(path,bytes,{onProgress:p=>progress.push(p)});
    await upload.confirmed;
    const info=await files.get({path});
    assert.equal(info.digest,hash(bytes));
    assert.equal(info.id,upload.fileId);
    assert.ok(progress.some(p=>p.done===bytes.length&&p.total===bytes.length));
    assert.deepEqual(await files.download(info),bytes);
    const stream=files.downloadStream(info,{range:[623,4*1024*1024+7121],revision:info.digest});
    assert.deepEqual(new Uint8Array(await new Response(stream).arrayBuffer()),bytes.slice(623,623+4*1024*1024+7121));
    const stale=files.downloadStream(info,{range:[bytes.length-1,2]});
    await assert.rejects(()=>stale.file,{code:'invalid_request'});
    await assert.rejects(()=>new Response(stale).arrayBuffer(),{code:'invalid_request'});
    const replacement=await files.upload(path,sample,{fileId:info.id,ifRevision:info.digest});
    await replacement.confirmed;
    assert.equal((await files.get(info.id)).digest,hash(sample));
    await assert.rejects(()=>files.upload(path,bytes,{fileId:info.id,ifRevision:info.digest}),{code:'conflict',reason:'revision'});
    const read=files.downloadStream(info,{revision:info.digest});
    await assert.rejects(()=>read.file,{code:'conflict',reason:'revision',message:/changed/});
    await assert.rejects(()=>new Response(read).arrayBuffer(),{code:'conflict'});
    assert.deepEqual(await files.download(info.id),sample);
  });

  run('lists real file pages, publishes moves and handles zero-length objects',async({open})=>{
    const {client,files}=await open();
    const refs=[];
    for(const name of ['maps/B.png','maps/C.pdf','maps/Empty.txt','maps/sub/A.png','maps-archive/D.tiff']){
      const id=await files.upload(name,name.endsWith('txt')?new Uint8Array():sample);
      await id.confirmed;
      refs.push(id.fileId);
    }
    const start=await client.changes();
    const first=await files.listPage({folder:'maps',limit:2});
    assert.deepEqual(first.files.map(f=>f.path),['maps/B.png','maps/C.pdf']);
    const second=await files.listPage({folder:'maps/',limit:2});
    assert.deepEqual(second.files,first.files);
    assert.deepEqual((await files.listPage({folder:'maps',limit:2,cursor:first.cursor})).files.map(f=>f.path),
      ['maps/Empty.txt','maps/sub/A.png']);
    assert.deepEqual(await files.download(refs[2]),new Uint8Array());
    const names=[];
    for await(const f of files.list({folder:'maps',media:['image'],pageSize:1}))names.push(f.path);
    assert.deepEqual(names,['maps/B.png','maps/sub/A.png']);
    await (await files.move(first.files[0],'maps/A.jpg')).confirmed;
    await assert.rejects(()=>files.listPage({folder:'maps',cursor:first.cursor}),{reason:'cursor_stale'});
    const rows=(await client.changes({cursor:start.cursor})).changes;
    assert.ok(rows.some(r=>r.entity==='file'&&r.kind==='remove'&&r.path==='maps/B.png'));
    assert.ok(rows.some(r=>r.entity==='file'&&r.kind==='put'&&r.path==='maps/A.jpg'));
    assert.ok(rows.every(r=>r.id===refs[0]));
  });

  run('refuses corrupt or unavailable bytes before capture and verifies stored data before each download',async({open,root,keep})=>{
    const broken={put(){},get:()=>new Uint8Array([1]),has:()=>true};
    const a=await open({files:broken});
    await assert.rejects(()=>a.files.upload(path,sample),{reason:'stored_file_mismatch'});
    assert.equal(a.peer.pending,0);
    assert.equal(a.log.head.seq,0);
    const empty=await open({files:null});
    await assert.rejects(()=>empty.files.upload(path,sample),{reason:'file_store_required'});
    const storage=join(root,'attachments.sqlite');
    const db=keep(new SQLiteFileStore(storage));
    assert.throws(()=>db.put(hash(sample),new Uint8Array([1])),/revision/);
    const b=await open({files:db});
    const item=await b.files.upload(path,sample);
    await item.confirmed;
    const external=keep(new DatabaseSync(storage));
    external.prepare('UPDATE mdb_file_bytes SET content=?').run(new Uint8Array([0]));
    assert.throws(()=>db.get(hash(sample)),/revision/);
    await assert.rejects(()=>b.files.download(item.fileId));
    const unrelated=join(root,'other.sqlite');
    const x=keep(new DatabaseSync(unrelated));
    x.exec('CREATE TABLE notes(id INTEGER)');
    assert.throws(()=>new SQLiteFileStore(unrelated),/dedicated/);
    assert.deepEqual(x.prepare('SELECT name FROM sqlite_schema').all().map(o=>o.name),['notes']);
  });

  run('resumes a transfer by index, rejects a changed chunk and cancels without publishing',async({open})=>{
    const {client,peer}=await open();
    const w=sdk.wire,session=client.currentSession(),transfer=sdk.uuidv7();
    const params={transfer,size:sample.length,path,digest:hash(sample),mutationId:sdk.uuidv7()};
    const start=p=>session.request('open_upload',w.openUploadParams.enc(p),{codec:w.openUploadResult});
    const chunk=(bytes,index=0)=>session.request('upload_chunk',w.uploadChunkParams.enc({transfer,index,bytes}));
    const token=new Map([[0,w.target.enc(transfer)]]);
    const one=await start(params);
    assert.equal(one.chunkSize,1<<20);
    await assert.rejects(()=>chunk(sample,1),{reason:'chunk_size'});
    await assert.rejects(()=>chunk(sample.slice(1)),{reason:'chunk_size'});
    await assert.rejects(()=>session.request('commit_upload',token),{reason:'incomplete_upload'});
    await chunk(sample);
    await chunk(sample);
    await assert.rejects(()=>chunk(sample.slice().reverse()),{reason:'chunk_collision'});
    const next=await start(params);
    assert.deepEqual(next.received,[0]);
    assert.equal(next.fileId,one.fileId);
    await assert.rejects(()=>start({...params,path:'Other.png'}),{reason:'transfer_collision'});
    await session.request('abort_upload',token);
    await assert.rejects(()=>chunk(sample),{reason:'transfer_expired'});
    await start({...params,digest:hash(sample.slice(1))});
    await chunk(sample);
    await assert.rejects(()=>session.request('commit_upload',token),{reason:'digest_mismatch'});
    assert.equal(peer.pending,0);
    assert.equal(peer.head.seq,0);
  });
}
