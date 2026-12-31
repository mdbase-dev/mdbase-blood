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
                         log=new ReplicaLog(runtime,options),online=true,files=new MemoryFileStore(),sharedFiles}={}){
      const host=keep(await openSdkHost(sdk,runtime,peer,{log,online,files,sharedFiles}));
      const client=keep(await host.client());
      return {peer,log,host,client,files:client.files,store:files};
    }
    await work({root,keep,close,collection,device,open,options});
  });

  for(const problem of ['file_mismatch','file_missing'])
  run('a blocked upload does not strand a confirmed download on '+problem,async ({open,options})=>{
    const log=new ReplicaLog(engine,options),repo=new MemoryFileStore(),files=new MemoryFileStore();
    const bytes=sample.slice(2),key=hash(sample),theirs=hash(bytes);
    let damaged=true;
    const sharedFiles={
      has:k=>(damaged&&problem==='file_mismatch'&&k===key)||repo.has(k),
      get:k=>damaged&&problem==='file_mismatch'&&k===key?new Uint8Array(sample.length):repo.get(k),
      put:(k,b)=>repo.put(k,b)
    };
    const a=await open({log,sharedFiles,online:false,files});
    const b=await open({log,peer:new Replica(engine,{...options,device:sdk.uuidv7()}),sharedFiles,online:false});
    const mine=await a.files.upload(path,sample);
    const other=await b.files.upload('other.jpg',bytes);
    await b.host.sync();
    await other.confirmed;
    const get=files.get.bind(files);
    if(problem==='file_missing')files.get=k=>damaged&&k===key?undefined:get(k);
    for(let i=0;i<2;i++){
      await assert.rejects(()=>a.host.sync(),{code:problem});
      assert.equal(log.head.seq,1);
      assert.equal(a.peer.head.seq,1);
      assert.equal(a.peer.pending,1);
      assert.deepEqual(files.get(theirs),bytes);
      assert.deepEqual(await a.files.download(other.fileId),bytes);
      assert.equal(repo.has(key),false);
    }
    damaged=false;
    const ok=await a.host.sync();
    assert.deepEqual(ok.files.fetched,{count:0,bytes:0});
    assert.equal((await mine.confirmed).seq,2);
    assert.deepEqual(repo.get(key),sample);
    assert.equal(a.peer.pending,0);
  });

  run('transfers a live file once, survives a lost byte-store acknowledgement and reopens offline',async ctx=>{
    const {root,keep,open,options,device,collection,close}=ctx;
    const logPath=join(root,'history.sqlite'),branch=join(root,'sender.sqlite'),remote=join(root,'reader.sqlite');
    const owner=join(root,'a-files.sqlite'),viewer=join(root,'b-files.sqlite'),shared=join(root,'exchange.sqlite');
    const reader=sdk.uuidv7(),key=hash(sample);
    const log=keep(new StoredReplicaLog(engine,logPath,options)),sharedFiles=keep(new SQLiteFileStore(shared));
    const writes=[],reads=[];
    const send=await open({log,files:keep(new SQLiteFileStore(owner)),online:false,
      peer:keep(new StoredReplica(engine,branch,{...options,device})),sharedFiles:{
        async has(k){reads.push(k);return sharedFiles.has(k);},
        async get(k){reads.push(k);return sharedFiles.get(k);},
        async put(k,bytes){writes.push(k);sharedFiles.put(k,bytes);throw Error('lost shared reply');},
      }});
    const one=await send.files.upload(path,sample);
    const two=await send.files.upload('river.png',sample);
    assert.deepEqual([...reads,...writes],[]);
    assert.equal((await send.files.get(one.fileId)).state,'pending_upload');
    await assert.rejects(()=>send.host.sync(),/lost shared reply/);
    assert.deepEqual(writes,[key]);
    assert.equal(log.head.seq,0);
    assert.equal(send.peer.pending,2);
    assert.equal(send.host.online,false);
    assert.match(send.host.lastSyncError.message,/lost shared reply/);
    await close();

    const other=await loadEngine(backend==='wasm'?'native':'wasm');
    const bytes=keep(new SQLiteFileStore(shared));
    const history=keep(StoredReplicaLog.open(other,logPath));
    const retry=await open({runtime:other,log:history,files:keep(new SQLiteFileStore(owner)),sharedFiles:bytes,
      peer:keep(StoredReplica.open(other,branch,{collection,device}))});
    const outcome=await retry.host.sync();
    assert.deepEqual(outcome.files.published,{count:0,bytes:0});
    assert.equal(outcome.head.seq,2);
    assert.equal(outcome.pending,0);
    const gets=[];
    const recipient=await open({log:history,files:keep(new SQLiteFileStore(viewer)),
      peer:keep(new StoredReplica(engine,remote,{...options,device:reader})),sharedFiles:{
        has:k=>bytes.has(k),put(){throw Error('no outgoing proposals');},
        async get(k){gets.push(k);return bytes.get(k);}
      }});
    assert.deepEqual((await recipient.host.sync({limit:1})).files,
      {published:{count:0,bytes:0},fetched:{count:1,bytes:sample.length}});
    assert.equal((await recipient.files.get(two.fileId)).state,'materialized');
    assert.deepEqual(await recipient.files.download(one.fileId),sample);
    assert.equal((await recipient.host.sync()).files.fetched.count,0);
    assert.deepEqual(gets,[key]);
    await close();

    const offline=await open({runtime:other,online:false,log:null,files:keep(new SQLiteFileStore(viewer)),
      peer:keep(StoredReplica.open(other,remote,{collection,device:reader}))});
    assert.deepEqual(await offline.files.download(two.fileId),sample);
    assert.equal((await offline.files.get(one.fileId)).state,'materialized');
    assert.equal(offline.peer.head.seq,2);
  });

  run('only fetches live revisions, with no upload or remote reads prompted by older metadata',async ({open,options})=>{
    const sharedFiles=new MemoryFileStore();
    const first=await open({sharedFiles});
    const {files,log}=first;
    const one=await files.upload(path,sample);
    await one.confirmed;
    const two=await files.upload('other.jpg',sample);
    await two.confirmed;
    const replacement=await files.upload(path,sample.slice(1),{fileId:one.fileId,ifRevision:hash(sample)});
    await replacement.confirmed;
    await (await files.delete(two.fileId)).confirmed;
    await (await files.move(await files.get(one.fileId),'moved.jpg',{updateRefs:true})).confirmed;
    const zero=await files.upload('empty.txt',new Uint8Array());
    await zero.confirmed;
    const old=hash(sample);
    assert.equal(sharedFiles.has(old),true);
    const reads=[],receive=await open({peer:new Replica(engine,{...options,device:sdk.uuidv7()}),log,sharedFiles:{
      has(){throw Error('no outgoing writes');},put(){throw Error('unexpected upload');},
      get(k){reads.push(k);assert.notEqual(k,old);return sharedFiles.get(k);}
    }});
    assert.deepEqual((await receive.host.sync({limit:1})).files.fetched,{count:2,bytes:sample.length-1});
    assert.equal(reads.length,2);
    assert.equal(receive.store.has(old),false);
    assert.deepEqual(await receive.files.download(await receive.files.get({path:'moved.jpg'})),sample.slice(1));
    assert.deepEqual(await receive.files.download(zero.fileId),new Uint8Array());
    assert.equal((await receive.client.get({path:'A.md'},{include:{body:true}})).body,'Photo ![River](moved.jpg)\n');
  });

  run('verifies both sides before publishing and tolerates a lost log acknowledgement',async ({open,options})=>{
    const log=new ReplicaLog(engine,options),repo=new MemoryFileStore(),files=new MemoryFileStore();
    let bad=true,puts=0,appendCount=0;
    const controller=new AbortController();
    const sharedFiles={
      has:k=>repo.has(k),
      async put(k,bytes){puts++;repo.put(k,bytes);controller.abort(Error('paused'));},
      get:k=>bad?new Uint8Array(sample.length):repo.get(k)
    };
    const target=await open({files,sharedFiles,online:false,log:{
      read:(...args)=>log.read(...args),
      async append(packet){
        appendCount++;
        assert.deepEqual(repo.get(hash(sample)),sample);
        await log.append(packet);
        throw Error('lost append response');
      }
    }});
    const claim=await target.files.upload(path,sample);
    const original=files.get.bind(files);
    files.get=()=>undefined;
    await assert.rejects(()=>target.host.sync(),{code:'file_missing'});
    files.get=()=>sample.slice(1);
    await assert.rejects(()=>target.host.sync(),{code:'file_mismatch'});
    assert.equal(puts,0);
    files.get=original;
    await assert.rejects(()=>target.host.sync({signal:controller.signal}),/paused/);
    await assert.rejects(()=>target.host.sync(),{code:'file_mismatch'});
    assert.equal(log.head.seq,0);
    assert.equal(target.peer.pending,1);
    bad=false;
    await assert.rejects(()=>target.host.sync(),/lost append response/);
    assert.equal(log.head.seq,1);
    assert.equal(target.peer.pending,1);
    assert.deepEqual((await target.host.sync()).files.published,{count:0,bytes:0});
    assert.equal((await claim.confirmed).seq,1);
    assert.equal(target.peer.pending,0);
    assert.equal(appendCount,1);
    assert.equal(puts,1);
    assert.equal(target.host.lastSyncError,undefined);
    assert.equal(target.host.online,true);
  });

  run('retries missing and corrupted downloads at the same head without inventing an upload',async ({open,options})=>{
    const first=await open();
    const uploaded=await first.files.upload(path,sample);
    await uploaded.confirmed;
    const id=uploaded.fileId;
    const files=new MemoryFileStore();
    let source,reads=0,puts=0;
    const sharedFiles={
      async get(k){assert.equal(k,hash(sample));reads++;return source;},
      has(){throw Error('unexpected inventory');},
      put(){throw Error('a missing remote object must not cause a local upload');}
    };
    const target=await open({log:first.log,files,sharedFiles,
      peer:new Replica(engine,{...options,device:sdk.uuidv7()})});
    const {host}=target;
    await assert.rejects(()=>host.sync(),{code:'file_missing'});
    assert.equal(target.peer.head.seq,1);
    assert.equal(host.online,false);
    assert.equal((await target.files.get(id)).state,'remote');
    source=new Uint8Array(sample.length);
    await assert.rejects(()=>host.sync(),{code:'file_mismatch'});
    assert.equal(files.has(hash(sample)),false);
    await assert.rejects(()=>target.files.download(id),{reason:'file_not_materialized'});
    assert.equal(reads,2);
    source=sample;
    const save=files.put.bind(files);
    files.put=async()=>{puts++;};
    await assert.rejects(()=>host.sync(),{code:'file_missing'});
    assert.equal(puts,1);
    assert.equal(host.lastSyncError.code,'file_missing');
    assert.equal((await target.files.get(id)).state,'remote');
    files.put=save;
    const result=await host.sync();
    assert.deepEqual(result.files.fetched,{count:1,bytes:sample.length});
    assert.equal(result.head.seq,1);
    assert.deepEqual(result.receipts,[]);
    assert.equal(host.online,true);
    assert.equal((await target.files.get(id)).state,'materialized');
    await host.goOffline();
    assert.deepEqual(await target.files.download(id),sample);
    assert.equal(reads,4);
    assert.equal(first.log.head.seq,1);
  });

  run('keeps stale offline replacements distinct from the accepted revision',async ({open,options})=>{
    const sharedFiles=new MemoryFileStore();
    const first=await open({sharedFiles});
    const original=await first.files.upload(path,sample);
    await original.confirmed;
    const {log}=first;
    const second=await open({sharedFiles,log,peer:new Replica(engine,{...options,device:sdk.uuidv7()})});
    await second.host.sync();
    await second.host.goOffline();
    const fileId=original.fileId,guard={fileId,ifRevision:hash(sample)};
    const draft=await second.files.upload(path,sample.slice(2),guard);
    const winner=await first.files.upload(path,sample.slice(1),guard);
    await winner.confirmed;
    assert.deepEqual(await second.files.download(fileId),sample.slice(2));
    const report=await second.host.sync();
    assert.equal(report.pending,0);
    assert.equal(report.files.fetched.count,1);
    assert.deepEqual(await second.files.download(fileId),sample.slice(1));
    assert.deepEqual(second.store.get(hash(sample.slice(2))),sample.slice(2));
    assert.equal(second.peer.view().receipts[draft.mutationId]?.state,'rejected');
    assert.equal(log.head.seq,2);
    assert.equal(sharedFiles.has(hash(sample.slice(2))),false);
  });

  run('requires a log and a separate local store for optional sharing',async ({open})=>{
    const sharedFiles=new MemoryFileStore();
    await assert.rejects(()=>open({sharedFiles,log:undefined,files:null}),/sharedFiles requires/);
    await assert.rejects(()=>open({sharedFiles,log:null}),/sharedFiles requires/);
    await assert.rejects(()=>open({sharedFiles:{put(){}}}),/sharedFiles requires/);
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
