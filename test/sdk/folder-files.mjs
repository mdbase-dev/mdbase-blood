// Use the production SDK without a substitute transport or file API.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,linkSync,readFileSync,renameSync,statSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {spawnSync} from 'node:child_process';
import {folderFixture,hello,request} from './stdio-fixture.mjs';

const test=(name,fn)=>nodeTest(name,{timeout:60000},fn);
const sample=Uint8Array.of(0,255,128,42,0,243,254,10);
const map='maps/Loch.JPG';
const fixture=(t,files={})=>folderFixture(t,{
  'mdbase.yaml':'spec_version: "0.3.0"\nname: File exchange\n',
  'Log.md':'See ![[maps/Loch.JPG|300]] and [map](maps/Loch.JPG).\n',...files,
});
const readBytes=(f,path)=>new Uint8Array(readFileSync(join(f.folder,path)));
const readStream=async stream=>new Uint8Array(await new Response(stream).arrayBuffer());
const names=async(files,options={})=>{
  const found=[];
  for await(const row of files.list(options))found.push(row.path);
  return found;
};

test('lists real attachments in a read-only folder and keeps Markdown, resources and private paths out',async t=>{
  const f=fixture(t,{[map]:sample,'maps/A.pdf':sample,'maps/sub/零.png':sample,'maps/empty.txt':'',
    'maps-archive/A.jpg':sample,'Views/x.base':'views: []\n','schema.json':'{}',
    'other/mdbase.yaml':'spec_version: "0.3.0"\n','other/private.png':sample,
    '.hidden/private.png':sample,'maps/.dot.png':sample,'node_modules/icon.jpg':sample,'linked.jpg':sample});
  linkSync(join(f.folder,'linked.jpg'),join(f.folder,'linked2.jpg'));
  symlinkSync('maps/Loch.JPG',join(f.folder,'alias.jpg'));
  symlinkSync('maps',join(f.folder,'alias'));
  const s=await f.open(),files=s.client.files;
  assert.deepEqual(await names(files,{pageSize:1}),['maps-archive/A.jpg','maps/A.pdf',map,'maps/empty.txt','maps/sub/零.png']);
  const meta=await files.get({path:map});
  assert.equal(meta.digest,sdk.revisionOf(sample));
  assert.equal(meta.size,sample.length);
  assert.equal(meta.mediaType,'image/jpeg');
  assert.equal(meta.media,'image');
  assert.equal(meta.state,'materialized');
  assert.equal(meta.contentProfile,'ordinary_blob');
  assert.deepEqual(await files.download(meta),sample);
  assert.deepEqual(await files.download({path:'maps/empty.txt'}),new Uint8Array());
  assert.deepEqual(await names(files,{folder:'maps/',media:['image'],pageSize:1}),[map,'maps/sub/零.png']);
  for(const path of ['Log.md','other/private.png','../nope.jpg','alias.jpg','linked.jpg','alias/Loch.JPG']){
    await assert.rejects(files.get({path}),{code:'not_found'});
  }
  const page=await files.listPage({folder:'maps',limit:1});
  assert.ok(page.cursor);
  await assert.rejects(files.listPage({media:['pdf'],cursor:page.cursor}),{reason:'cursor_stale'});
  f.write('maps/Z.png',sample);
  await assert.rejects(files.listPage({folder:'maps',cursor:page.cursor}),{reason:'cursor_stale'});
  await s.close();
  renameSync(join(f.folder,map),join(f.folder,'maps/Moved.jpg'));
  const opened=await f.open();
  assert.equal((await opened.client.files.get(meta.id)).path,'maps/Moved.jpg');
  assert.deepEqual(await opened.client.files.download(meta.id),sample);
});

test('uses bounded streaming reads with exact ranges and a pinned snapshot',async t=>{
  const big=Uint8Array.from({length:6*1024*1024+373},(_,i)=>i%251);
  const f=fixture(t,{[map]:big});
  const {client}=await f.open();
  const files=client.files,info=await files.get({path:map});
  const source=files.downloadStream(info,{range:[623,5*1024*1024+7121],revision:info.digest});
  assert.equal((await source.file).digest,info.digest);
  f.write(map,sample);
  assert.deepEqual(await readStream(source),big.slice(623,623+5*1024*1024+7121));
  const stale=files.downloadStream(info,{revision:info.digest});
  await assert.rejects(stale.file,{code:'conflict',reason:'revision'});
  await assert.rejects(readStream(stale),{code:'conflict'});
  const bad=files.downloadStream(info,{range:[sample.length-1,2]});
  await assert.rejects(bad.file,{code:'invalid_request',reason:'invalid_range'});
  await assert.rejects(readStream(bad),{code:'invalid_request'});
  assert.deepEqual(await files.download(info.id),sample);
  assert.deepEqual(readBytes(f,map),sample);
});

test('uploads real bytes, replaces with a guard, restarts and replays a durable mutation',async t=>{
  const f=fixture(t);
  const a=await f.open({apply:true});
  const mutationId=sdk.uuidv7();
  const w=await a.client.files.upload(map,sample,{mutationId});
  await w.confirmed;
  assert.deepEqual(readBytes(f,map),sample);
  const saved=await a.client.files.get(w.fileId);
  assert.equal(saved.path,map);
  assert.equal(saved.digest,sdk.revisionOf(sample));
  assert.deepEqual(await a.client.files.download(saved.id),sample);
  await a.close();
  const b=await f.open({apply:true});
  const {files}=b.client;
  const big=new Uint8Array(3*1024*1024+123);
  for(let i=0;i<big.length;i++)big[i]=(i*17)%251;
  const progress=[];
  const put=await files.upload(map,new Blob([big]),{fileId:saved.id,ifRevision:saved.digest,onProgress:e=>progress.push(e)});
  await put.confirmed;
  assert.equal(put.fileId,saved.id);
  assert.deepEqual(readBytes(f,map),big);
  const next=await files.get(saved.id);
  assert.equal(next.digest,sdk.revisionOf(big));
  assert.equal(progress.at(-1).done,big.length);
  assert.equal(progress.at(-1).total,big.length);
  await assert.rejects(()=>files.upload(map,sample,{fileId:saved.id,ifRevision:saved.digest}),{code:'conflict',reason:'revision'});
  await assert.rejects(()=>files.delete(saved),{code:'conflict'});
  const retry=await files.upload(map,sample,{mutationId});
  await retry.confirmed;
  assert.equal(retry.fileId,saved.id);
  await assert.rejects(()=>files.upload(map,sample.slice(1),{mutationId}),{code:'conflict',reason:'mutation_collision'});
  assert.deepEqual(await files.download(saved.id),big);
  await b.close();
  const c=await f.open();
  assert.deepEqual(await c.client.files.download(saved.id),big);
});

test('moves an external image and both link syntaxes in one published change then deletes it',async t=>{
  const f=fixture(t,{[map]:sample});
  const s=await f.open({apply:true}),{client}=s,{files}=client;
  chmodSync(join(f.folder,map),0o640);
  const old=await files.get({path:map});
  const dest='archive/Bay.jpg';
  const note=await client.get({path:'Log.md'},{include:{body:true}});
  const cursor=(await client.changes()).cursor;
  const mutationId=sdk.uuidv7();
  const moved=await files.move(old,dest,{ifRevision:old.digest,mutationId,updateRefs:true});
  await moved.confirmed;
  assert.equal(f.read('Log.md'),'See ![[archive/Bay.jpg|300]] and [map](archive/Bay.jpg).\n');
  assert.equal((await client.get(note.id,{include:{body:true}})).body,f.read('Log.md'));
  assert.deepEqual(readBytes(f,dest),sample);
  assert.equal(statSync(join(f.folder,dest)).mode&0o777,0o640);
  assert.throws(()=>readBytes(f,map),{code:'ENOENT'});
  assert.equal((await files.get(old.id)).path,dest);
  const page=await client.changes({cursor,limit:1});
  const rest=await client.changes({cursor:page.cursor});
  const changes=page.changes.concat(rest.changes);
  assert.equal(changes.length,3);
  assert.equal(new Set(changes.map(e=>e.version)).size,1);
  assert.deepEqual(changes.map(e=>[e.entity,e.kind,e.path,e.id]),[
    ['record','put','Log.md',note.id],['file','remove',map,old.id],['file','put',dest,old.id],
  ]);
  await s.close();
  const second=await f.open({apply:true});
  const reopened=second.client.files;
  const again=await reopened.move(old,dest,{ifRevision:old.digest,mutationId,updateRefs:true});
  await again.confirmed;
  const current=await reopened.get(old.id);
  assert.equal(current.path,dest);
  await (await reopened.delete(current,{ifRevision:current.digest})).confirmed;
  assert.throws(()=>readBytes(f,dest),{code:'ENOENT'});
  await assert.rejects(()=>reopened.get(old.id),{code:'not_found'});
  assert.deepEqual(await names(reopened),[]);
});

test('resumes by chunk index, rejects collisions, verifies the digest and aborts privately',async t=>{
  const f=fixture(t);
  const {client}=await f.open({apply:true});
  const w=sdk.wire,session=client.currentSession(),transfer=sdk.uuidv7();
  const params={transfer,size:sample.length,path:map,digest:sdk.revisionOf(sample),mutationId:sdk.uuidv7()};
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
  await start({...params,digest:sdk.revisionOf(sample.slice(1))});
  await chunk(sample);
  await assert.rejects(()=>session.request('commit_upload',token),{reason:'digest_mismatch'});
  await session.request('abort_upload',token);
  assert.deepEqual(await names(client.files),[]);
  assert.throws(()=>readBytes(f,map),{code:'ENOENT'});
  await start(params);
  await chunk(sample);
  await session.request('commit_upload',token);
  assert.deepEqual(await client.files.download(one.fileId),sample);
});

test('publishes empty files and refuses protected paths, read-only requests and accidental overwrites',async t=>{
  const f=fixture(t,{[map]:sample,'other/mdbase.yaml':'spec_version: "0.3.0"\n'});
  const ro=await f.open();
  await assert.rejects(()=>ro.client.files.upload('pic.jpg',sample),{code:'forbidden'});
  await ro.close();
  const s=await f.open({apply:true});
  const {files}=s.client;
  const e=await files.upload('maps/empty.txt',new Uint8Array());
  await e.confirmed;
  const empty=await files.get(e.fileId);
  assert.equal(empty.size,0);
  assert.deepEqual(await files.download(empty),new Uint8Array());
  await (await files.upload(empty.path,new Uint8Array(),{fileId:empty.id,ifRevision:empty.digest})).confirmed;
  for(const p of [map,'other/c.png','Log.md','mdbase.yaml','Views/new.base','.private/test.jpg']){
    await assert.rejects(()=>files.upload(p,sample.slice(1)),undefined,p);
  }
  await assert.rejects(()=>files.move(empty,map),{code:'conflict'});
  assert.deepEqual(await names(files),[map,empty.path]);
  assert.deepEqual(readBytes(f,map),sample);
  assert.equal(f.read('Log.md'),'See ![[maps/Loch.JPG|300]] and [map](maps/Loch.JPG).\n');
});

const probe=process.env.MDBASE_DATA_PROBE;
function interrupt(f,point,frames){
  const input=Buffer.concat([hello([{major:1,minor:3}]),...frames]);
  const child=spawnSync(probe,[...f.args,'--apply'],{
    input,timeout:20000,env:{...process.env,MDBASE_TEST_KILL_AFTER:point},
  });
  assert.equal(child.signal,'SIGKILL',point+': '+child.stderr);
}
if(probe)for(const recovery of ['stdio','wasm']){
  test('recovers a mixed text and binary journal and replays the receipt via '+recovery,async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    const {DatabaseSync}=await import('node:sqlite');
    for(const kind of ['move','replace']){
      const before=['before-prepare','prepared','published','backup-0','install-0'];
      if(kind==='move')before.push('backup-1','install-2');
      const after=['committed','release-new','retired','before-identity','during-identity','before-commit','identity'];
      for(const point of before.concat(after)){
        const f=fixture(t,{[map]:sample});
        const dest='archive/Bay.jpg';
        const next=sample.slice().reverse();
        const setup=await f.open();
        const old=await setup.client.files.get({path:map});
        const note=await setup.client.get({path:'Log.md'});
        const mutationId=sdk.uuidv7(),transfer=sdk.uuidv7(),w=sdk.wire;
        const move={kind:'file_move',id:old.id,from:map,to:dest,ifRevision:old.digest,updateRefs:true};
        const replace={transfer,path:map,fileId:old.id,mutationId,size:next.length,digest:sdk.revisionOf(next),ifRevision:old.digest};
        await setup.close();
        const frames=kind==='move'?[request(1,'submit',w.submitParams.enc({mutationId,ops:[move]}))]:[
          request(1,'open_upload',w.openUploadParams.enc(replace)),
          request(2,'upload_chunk',w.uploadChunkParams.enc({transfer,index:0,bytes:next})),
          request(3,'commit_upload',new Map([[0,w.target.enc(transfer)]])),
        ];
        interrupt(f,point,frames);
        const committed=after.includes(point);
        const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
        try{
          const row=db.prepare('SELECT payload FROM pending').get();
          if(!['before-prepare','identity'].includes(point)){
            const {delta,files}=JSON.parse(row.payload);
            assert.equal(delta.client_receipt.mutation,mutationId);
            assert.equal(delta.asset.id,old.id);
            assert.equal(files.length,kind==='move'?3:1);
            assert.doesNotMatch(row.payload,/See !|archive\/Bay\.jpg\|300/);
          }
          for(const table of ['client_receipts','client_assets']){
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,point==='identity'?1:0,point);
          }
        }finally{db.close()}
        if(recovery==='wasm'){
          const other=await LocalFolder.open(f.folder,null,{backend:'wasm'});
          await other.close();
        }
        const s=await f.open({apply:true});
        const {client}=s,{files}=client;
        const changed=committed&&kind==='move';
        const at=changed?dest:map;
        const absent=changed?map:dest;
        assert.equal((await files.get(old.id)).path,at,kind+'/'+point);
        assert.throws(()=>readBytes(f,absent),{code:'ENOENT'});
        assert.deepEqual(readBytes(f,at),committed&&kind==='replace'?next:sample);
        const body=await client.get(note.id,{include:{body:true}});
        assert.equal(body.body,'See ![['+at+'|300]] and [map]('+at+').\n',point);
        assert.equal(f.read('Log.md'),body.body);
        const receipt=kind==='move'?await client.submit([move],{mutationId}):
          await files.upload(map,next,{fileId:old.id,ifRevision:old.digest,mutationId});
        await receipt.confirmed;
        assert.equal((await files.get(old.id)).path,kind==='move'?dest:map);
        assert.deepEqual(await files.download(old.id),kind==='move'?sample:next);
        await s.close();
      }
    }
  });
}

test('rejects stale file guards, an outside text edit and mixed batches before publishing',async t=>{
  const f=fixture(t,{[map]:sample,'Other.md':'before\n'});
  const s=await f.open({apply:true}),c=s.client;
  const old=await c.files.get({path:map});
  const move={kind:'file_move',id:old.id,from:map,to:'new.jpg',updateRefs:true,ifRevision:old.digest};
  const note=await c.get({path:'Other.md'});
  const del={kind:'delete',id:note.id,ifRevision:note.revision};
  await assert.rejects(()=>c.submit([move,del]),{code:'upgrade_required'});
  assert.equal(f.read('Other.md'),'before\n');
  const mutationId=sdk.uuidv7();
  f.write('Other.md','changed outside\n');
  await assert.rejects(()=>c.submit([move],{mutationId}),{code:'conflict',reason:'concurrent_modification'});
  assert.equal(f.read('Other.md'),'changed outside\n');
  assert.deepEqual(readBytes(f,map),sample);
  const changed=sample.slice(1);
  f.write(map,changed);
  await assert.rejects(()=>c.submit([move],{mutationId}),{code:'conflict'});
  await assert.rejects(()=>c.files.delete(old,{ifRevision:old.digest}),{code:'conflict'});
  assert.deepEqual(readBytes(f,map),changed);
  assert.equal(f.read('Log.md'),'See ![[maps/Loch.JPG|300]] and [map](maps/Loch.JPG).\n');
  assert.throws(()=>readBytes(f,'new.jpg'),{code:'ENOENT'});
  const current=await c.files.get(old.id);
  await (await c.files.move(current,'new.jpg',{mutationId,ifRevision:current.digest})).confirmed;
  assert.deepEqual(readBytes(f,'new.jpg'),changed);
  assert.equal(f.read('Other.md'),'changed outside\n');
});

test('resolves linked files in direct lookup, query and live projections across external renames',async t=>{
  const f=fixture(t,{[map]:sample});
  const s=await f.open({apply:true}),c=s.client;
  const opts={include:{links:true}};
  const note=await c.get({path:'Log.md'},opts);
  const file=await c.files.get({path:map});
  const expected={kind:'file',target:file.id,path:map};
  const {resolutions}=await c.resolveLinks('Log.md',['[[maps/Loch.JPG]]','[map](maps/Loch.JPG)']);
  assert.deepEqual(resolutions,[expected,expected]);
  assert.deepEqual(note.links.map(l=>l.resolution),resolutions);
  const first=await c.query({},opts);
  assert.deepEqual(first.records[0].links,note.links);
  const live=c.live({},opts);
  const start=await c.changes();
  const until=async(kind)=>{
    const end=Date.now()+20000;
    while(live.records[0]?.links[0]?.resolution.kind!==kind){
      if(Date.now()>end)assert.fail('Missing live file resolution '+kind);
      await new Promise(resolve=>setTimeout(resolve,20));
    }
  };
  try{
    await live.ready;
    assert.deepEqual(live.records[0].links,note.links);
    renameSync(join(f.folder,map),join(f.folder,'new.png'));
    await until('not_found');
    const page=await c.changes({cursor:start.cursor});
    const rows=page.changes.filter(r=>r.entity==='file');
    assert.deepEqual(rows.map(r=>[r.id,r.kind,r.path]),[[file.id,'remove',map],[file.id,'put','new.png']]);
    assert.equal(rows[0].version,rows[1].version);
    assert.equal(live.records[0].revision,note.revision);
    const outside=await c.files.get(file.id);
    assert.equal(outside.path,'new.png');
    await (await c.files.move(outside,map,{updateRefs:false})).confirmed;
    await until('file');
    assert.deepEqual(live.records[0].links,note.links);
    const local=await c.changes({cursor:page.cursor});
    assert.deepEqual(local.changes.map(e=>[e.kind,e.path]),[['remove','new.png'],['put',map]]);
    await (await c.files.delete(file)).confirmed;
    await until('not_found');
  }finally{live.close()}
});
