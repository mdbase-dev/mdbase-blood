// Use the production SDK without a substitute transport or file API.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,linkSync,readFileSync,renameSync,statSync,symlinkSync,utimesSync} from 'node:fs';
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
  assert.ok(saved.confirmedSeq>0);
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
  assert.ok(next.confirmedSeq>saved.confirmedSeq);
  assert.equal(progress.at(-1).done,big.length);
  assert.equal(progress.at(-1).total,big.length);
  await assert.rejects((await files.upload(map,sample,{fileId:saved.id,ifRevision:saved.digest})).confirmed,{code:'conflict',reason:'revision'});
  await assert.rejects((await files.delete(saved)).confirmed,{code:'conflict'});
  const retry=await files.upload(map,sample,{mutationId});
  await retry.confirmed;
  assert.equal(retry.fileId,saved.id);
  await assert.rejects(()=>files.upload(map,sample.slice(1),{mutationId}),{code:'conflict',reason:'mutation_collision'});
  assert.deepEqual(await files.download(saved.id),big);
  await b.close();
  const c=await f.open();
  assert.deepEqual(await c.client.files.download(saved.id),big);
  assert.equal((await c.client.files.get(saved.id)).confirmedSeq,next.confirmedSeq);
});

test('only a successful publication of this identity, path and digest can confirm an attachment',async t=>{
  const f=fixture(t,{'Outside.bin':sample});
  const host=await f.open({apply:true}),files=host.client.files;
  const other=await files.get({path:'Outside.bin'});
  assert.equal(other.confirmedSeq,0);
  const m=sdk.uuidv7();
  const put=await files.upload(map,sample,{mutationId:m});
  await put.confirmed;
  const first=await files.get(put.fileId);
  const stream=files.downloadStream(first);
  assert.equal((await stream.file).confirmedSeq,first.confirmedSeq);
  assert.deepEqual(await readStream(stream),sample);
  const all=await Array.fromAsync(files.list({pageSize:1}));
  assert.equal(all.find(row=>row.id===put.fileId).confirmedSeq,first.confirmedSeq);
  assert.ok(first.confirmedSeq>0);
  const path=join(f.folder,map),stamp=statSync(path);
  const altered=Uint8Array.from(sample,n=>255-n);
  f.write(map,altered);
  utimesSync(path,stamp.atime,stamp.mtime);
  const changed=await files.get(first.id);
  assert.equal(changed.confirmedSeq,0);
  assert.equal(changed.digest,sdk.revisionOf(altered));
  const retried=await files.upload(map,sample,{mutationId:m});
  await retried.confirmed;
  assert.deepEqual(readBytes(f,map),altered);
  assert.equal((await files.get(first.id)).confirmedSeq,0);
  await (await files.upload(map,sample,{fileId:first.id,ifRevision:changed.digest})).confirmed;
  const replaced=await files.get(first.id);
  assert.ok(replaced.confirmedSeq>first.confirmedSeq);
  const renamed='maps/diagram.jpg';
  renameSync(path,join(f.folder,renamed));
  const disk=await files.get(first.id);
  assert.equal(disk.path,renamed);
  assert.equal(disk.confirmedSeq,0);
  await (await files.move(disk,map,{ifRevision:disk.digest})).confirmed;
  const moved=await files.get(first.id);
  assert.ok(moved.confirmedSeq>replaced.confirmedSeq);
  await (await files.delete(moved,{ifRevision:moved.digest})).confirmed;
  const last=await files.upload(map,sample);
  await last.confirmed;
  assert.notEqual(last.fileId,first.id);
  const again=await files.get(last.fileId);
  assert.ok(again.confirmedSeq>moved.confirmedSeq);
  await host.close();
  const after=await f.open();
  assert.equal((await after.client.files.get(again.id)).confirmedSeq,again.confirmedSeq);
  assert.equal((await after.client.files.get(other.id)).confirmedSeq,0);
});

test('an earlier v5 identity is readable without manufacturing a file confirmation',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const f=fixture(t);
  const host=await f.open({apply:true});
  const saved=await host.client.files.upload(map,sample);
  await saved.confirmed;
  await host.close();
  const connection=()=>new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'));
  const db=connection();
  try{db.exec('DROP TABLE client_publications')}finally{db.close()}
  const old=await f.open();
  const entry=await old.client.files.get(saved.fileId);
  assert.equal(entry.path,map);
  assert.equal(entry.confirmedSeq,0);
  await old.close();
  const verify=connection();
  try{
    assert.equal(verify.prepare("SELECT 1 FROM sqlite_schema WHERE name='client_publications'").get(),undefined);
  }finally{verify.close()}
  const current=await f.open({apply:true});
  await (await current.client.files.move(entry,'moved.jpg',{ifRevision:entry.digest})).confirmed;
  assert.ok((await current.client.files.get(entry.id)).confirmedSeq>0);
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
        const recovered=await files.get(old.id);
        assert.equal(recovered.path,at,kind+'/'+point);
        assert.equal(recovered.confirmedSeq,committed?1:0,kind+'/'+point);
        assert.throws(()=>readBytes(f,absent),{code:'ENOENT'});
        assert.deepEqual(readBytes(f,at),committed&&kind==='replace'?next:sample);
        const body=await client.get(note.id,{include:{body:true}});
        assert.equal(body.body,'See ![['+at+'|300]] and [map]('+at+').\n',point);
        assert.equal(f.read('Log.md'),body.body);
        const receipt=kind==='move'?await client.submit([move],{mutationId}):
          await files.upload(map,next,{fileId:old.id,ifRevision:old.digest,mutationId});
        await receipt.confirmed;
        const final=await files.get(old.id);
        assert.equal(final.path,kind==='move'?dest:map);
        assert.equal(final.confirmedSeq,1,'one publication after replay at '+point);
        assert.deepEqual(await files.download(old.id),kind==='move'?sample:next);
        await s.close();
      }
    }
  });
}

test('previews and publishes a file move alongside an update, creation and deletion',async t=>{
  const f=fixture(t,{[map]:sample,'Travel.md':'Travel\n','Old.md':'Discard\n'});
  const first=await f.open({apply:true}),c=first.client;
  const file=await c.files.get({path:map});
  const travel=await c.get({path:'Travel.md'}),old=await c.get({path:'Old.md'});
  const dest='archive/Loch.jpg',id=sdk.uuidv7(),mutationId=sdk.uuidv7();
  const include={links:true,body:true};
  const ops=[
    {kind:'update',id:travel.id,ifRevision:travel.revision,patch:new Map([['visited',true]])},
    {kind:'file_move',id:file.id,from:map,to:dest,ifRevision:file.digest,updateRefs:true},
    {kind:'create',id,path:'New.md',body:'![[archive/Loch.jpg]]\n'},
    {kind:'delete',id:old.id,ifRevision:old.revision},
  ];
  const cursor=(await c.changes()).cursor;
  const preview=await c.submit(ops,{dryRun:true,include,mutationId});
  const projected=preview.receipt.records;
  assert.deepEqual(projected.map(r=>r.id),[travel.id,id]);
  assert.deepEqual(projected[1].links[0].resolution,{kind:'file',target:file.id,path:dest});
  assert.equal(await c.find(id),null);
  assert.equal(f.read('Travel.md'),'Travel\n');
  assert.equal(f.read('Old.md'),'Discard\n');
  assert.deepEqual(readBytes(f,map),sample);
  assert.equal((await c.files.get(file.id)).path,map);
  assert.equal((await c.changes({cursor})).changes.length,0);
  const receipt=await (await c.submit(ops,{include,mutationId})).published;
  // Preview and publication capture separate wall clocks.
  const persisted=({mtime,...row})=>{assert.ok(Number.isFinite(mtime));return row;};
  assert.deepEqual(receipt.records.map(persisted),projected.map(persisted));
  assert.equal(f.read('Log.md'),'See ![[archive/Loch.jpg|300]] and [map](archive/Loch.jpg).\n');
  assert.equal(f.read('New.md'),'![[archive/Loch.jpg]]\n');
  assert.equal((await c.get(travel.id)).frontmatter.visited,true);
  assert.equal(await c.find(old.id),null);
  assert.equal((await c.get(id,{include})).links[0].resolution.target,file.id);
  const {changes}=await c.changes({cursor});
  assert.equal(new Set(changes.map(e=>e.version)).size,1);
  assert.deepEqual(changes.map(e=>e.path).sort(),['Log.md','New.md','Old.md','Travel.md',map,dest].sort());
  await first.close();
  const second=await f.open({apply:true}),next=second.client;
  assert.equal((await next.get({path:'New.md'})).id,id);
  assert.equal((await next.files.get(file.id)).path,dest);
  assert.deepEqual(await next.files.download(file.id),sample);
  await (await next.submit(ops,{mutationId})).confirmed;
  const remove={kind:'file_delete',id:file.id,ifRevision:file.digest};
  await (await next.submit([remove,{kind:'delete',id}])).published;
  assert.equal(await next.find(id),null);
  await assert.rejects(()=>next.files.get(file.id),{code:'not_found'});
  assert.throws(()=>readBytes(f,dest),{code:'ENOENT'});
});

function groupFixture(t){
  return fixture(t,{[map]:sample,'lens.png':sample.slice(2),'erase.pdf':sample.slice(1)});
}

async function groupEdit(client) {
  const [a,b,c]=await Promise.all([map,'lens.png','erase.pdf'].map(path=>client.files.get({path})));
  const id=sdk.uuidv7(),mutationId=sdk.uuidv7();
  const dest='archive/Bay.jpg',photo='archive/Camera.png';
  const move=(f,to,updateRefs)=>({kind:'file_move',id:f.id,from:f.path,to,ifRevision:f.digest,updateRefs});
  const ops=[
    move(a,dest,true),
    {kind:'create',id,path:'New.md',body:'![[archive/Bay.jpg]] ![[archive/Camera.png]]\n'},
    move(b,photo,false),
    {kind:'file_delete',id:c.id,ifRevision:c.digest},
  ];
  return {a,b,c,id,mutationId,dest,photo,ops};
}

async function checkGroup(f,client,edit,after) {
  const {a,b,c,id,dest,photo}=edit;
  for(const [file,to,bytes] of [[a,dest,sample],[b,photo,sample.slice(2)]]){
    const at=after?to:file.path;
    assert.equal((await client.files.get(file.id)).path,at);
    assert.deepEqual(await client.files.download(file.id),bytes);
    assert.deepEqual(readBytes(f,at),bytes);
    assert.throws(()=>readBytes(f,after?file.path:to),{code:'ENOENT'});
  }
  const at=after?dest:a.path;
  assert.equal(f.read('Log.md'),'See ![['+at+'|300]] and [map]('+at+').\n');
  if(after){
    assert.throws(()=>readBytes(f,c.path),{code:'ENOENT'});
    await assert.rejects(()=>client.files.get(c.id),{code:'not_found'});
    const note=await client.get(id,{include:{links:true,body:true}});
    assert.equal(note.body,f.read('New.md'));
    assert.deepEqual(note.links.map(l=>l.resolution.target),[a.id,b.id]);
  }else{
    assert.deepEqual(await client.files.download(c.id),sample.slice(1));
    assert.equal(await client.find(id),null);
    assert.throws(()=>f.read('New.md'),{code:'ENOENT'});
  }
}

test('two file moves, a file deletion and text changes use one guarded observation and feed version',async t=>{
  const f=groupFixture(t);
  const s=await f.open({apply:true}),client=s.client;
  const edit=await groupEdit(client),{ops,mutationId}=edit;
  const {cursor}=await client.changes();
  const include={body:true,links:true};
  const stale={...ops[3],ifRevision:'sha256:'+'f'.repeat(64)};
  await assert.rejects((await client.submit([...ops.slice(0,-1),stale])).confirmed,{code:'conflict'});
  await assert.rejects(()=>client.submit([ops[0],{...ops[2],to:ops[0].to.toUpperCase()}]),{code:'invalid_request'});
  await assert.rejects(()=>client.submit([ops[2],ops[2]]),{code:'invalid_request'});
  const preview=await client.submit(ops,{include,mutationId,dryRun:true});
  assert.deepEqual(preview.receipt.records[0].links.map(l=>l.resolution.target),[edit.a.id,edit.b.id]);
  await checkGroup(f,client,edit,false);
  assert.equal((await client.changes({cursor})).changes.length,0);
  const accepted=await (await client.submit(ops,{include,mutationId})).confirmed;
  assert.deepEqual(accepted.records[0].links,preview.receipt.records[0].links);
  await checkGroup(f,client,edit,true);
  const page=await client.changes({cursor});
  assert.equal(page.changes.length,7);
  assert.equal(new Set(page.changes.map(e=>e.version)).size,1);
  assert.deepEqual(page.changes.filter(e=>e.entity==='file').map(e=>[e.kind,e.path]),[
    ['remove',edit.a.path],['put',edit.dest],['remove',edit.b.path],['put',edit.photo],['remove',edit.c.path],
  ]);
  assert.equal((await client.changes({cursor:page.cursor})).changes.length,0);
  await s.close();
  const second=await f.open({apply:true});
  await (await second.client.submit(ops,{mutationId})).published;
  await checkGroup(f,second.client,edit,true);
});

test('a schema, typed note and file move validate and commit together',async t=>{
  const f=fixture(t,{[map]:sample});
  const first=await f.open({apply:true});
  const c=first.client,file=await c.files.get({path:map});
  const mutationId=sdk.uuidv7(),id=sdk.uuidv7();
  const doc=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');
  const ops=status=>[
    {kind:'resource_put',path:'_types/task.md',doc,mustNotExist:true},
    {kind:'file_move',id:file.id,from:map,to:'photo.jpg',ifRevision:file.digest,updateRefs:false},
    {kind:'create',id,path:'Tasks/Try.md',body:'![[/photo.jpg]] ![[photo.jpg]]',
      frontmatter:new Map([['type','task'],['title','Try'],['status',status]])},
  ];
  const failedId=sdk.uuidv7();
  const rejected=await c.submit(ops('invalid'),{mutationId:failedId});
  await assert.rejects(rejected.confirmed,{code:'invalid_record'});
  assert.deepEqual(await c.receipt(failedId),rejected.receipt);
  assert.throws(()=>f.read('_types/task.md'),{code:'ENOENT'});
  assert.equal(await c.find(id),null);
  assert.equal((await c.files.get(file.id)).path,map);
  await (await c.submit(ops('open'),{mutationId})).confirmed;
  assert.equal(f.read('_types/task.md'),doc);
  await first.close();
  const next=(await f.open({apply:true})).client;
  assert.equal((await next.files.get(file.id)).path,'photo.jpg');
  assert.deepEqual(await next.receipt(failedId),rejected.receipt);
  const note=await next.get(id,{include:{links:true}});
  assert.deepEqual(note.types,['task']);
  // A bare wiki target searches record names and IDs. A file at
  // the collection root needs an explicit path.
  assert.deepEqual(note.links.map(l=>l.resolution),[
    {kind:'file',target:file.id,path:'photo.jpg'}, {kind:'not_found'},
  ]);
  assert.ok(note.frontmatter.created);
});

if(probe)for(const recovery of ['stdio','wasm']){
  test('preserves all recovery material if the SQL row and journal disagree via '+recovery,async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    const {DatabaseSync}=await import('node:sqlite');
    const {createHash}=await import('node:crypto');
    const {readdirSync}=await import('node:fs');
    for(const point of ['install-3','committed']){
      const f=groupFixture(t),setup=await f.open();
      const edit=await groupEdit(setup.client);
      await setup.close();
      const {mutationId,ops}=edit;
      interrupt(f,point,[request(1,'submit',sdk.wire.submitParams.enc({mutationId,ops}))]);
      const file=join(f.folder,'.mdbase','blood','blood-v1.sqlite');
      const sql=action=>{
        const db=new DatabaseSync(file);
        try{return action(db);}finally{db.close();}
      };
      const saved=sql(db=>db.prepare('SELECT * FROM pending').get());
      const stage=payload=>sql(db=>db.prepare('UPDATE pending SET payload=?,checksum=?')
        .run(payload,createHash('sha256').update(saved.id+payload).digest('hex')));
      const dir=join(f.folder,'.mdbase-blood-txn');
      const journal=()=>readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name))]);
      const before=journal(), visible=[f.read('New.md'),f.read('Log.md'),readBytes(f,edit.dest)];
      const retry=async()=>{
        const session=recovery==='stdio'?await f.open():await LocalFolder.open(f.folder,null,{backend:'wasm'});
        await session.close();
      };
      for(const change of ['order','hash']){
        const pending=JSON.parse(saved.payload);
        if(change==='order')pending.files.reverse();
        else pending.files.find(e=>e.name==='Log.md').new='a'.repeat(64);
        const raw=JSON.stringify(pending);
        stage(raw);
        await assert.rejects(retry,recovery==='stdio'?/different file transaction/i:/pending files and journal/i);
        assert.deepEqual(journal(),before);
        assert.deepEqual([f.read('New.md'),f.read('Log.md'),readBytes(f,edit.dest)],visible);
        assert.equal(sql(db=>db.prepare('SELECT payload FROM pending').get().payload),raw);
      }
      stage(saved.payload);
      await retry();
      const s=await f.open({apply:true});
      await checkGroup(f,s.client,edit,point==='committed');
      await (await s.client.submit(ops,{mutationId})).confirmed;
      await checkGroup(f,s.client,edit,true);
      await s.close();
    }
  });

  test('refuses a damaged file binding or unexpected bytes before completing recovery via '+recovery,async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    const {DatabaseSync}=await import('node:sqlite');
    const {createHash}=await import('node:crypto');
    const f=groupFixture(t);
    const setup=await f.open();
    const edit=await groupEdit(setup.client);
    await setup.close();
    const {mutationId,ops,dest,photo}=edit;
    interrupt(f,'before-identity',[request(1,'submit',sdk.wire.submitParams.enc({mutationId,ops}))]);
    const file=join(f.folder,'.mdbase','blood','blood-v1.sqlite');
    function access(dbFn){
      const db=new DatabaseSync(file);
      try{return dbFn(db);}finally{db.close();}
    }
    const saved=access(db=>db.prepare('SELECT * FROM pending').get());
    const retry=async()=>{
      const session=recovery==='stdio'?await f.open():await LocalFolder.open(f.folder,null,{backend:'wasm'});
      await session.close();
    };
    const checkPending=()=>access(db=>{
      assert.equal(db.prepare('SELECT count(*) AS n FROM pending').get().n,1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM client_assets').get().n,0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM client_receipts').get().n,0);
    });
    const stage=payload=>access(db=>{
      const hash=createHash('sha256').update(saved.id+payload).digest('hex');
      db.prepare('UPDATE pending SET payload=?,checksum=?').run(payload,hash);
    });
    const damaged=JSON.parse(saved.payload);
    assert.equal(damaged.delta.asset.length,3);
    damaged.delta.asset[1].id=damaged.delta.asset[0].id;
    stage(JSON.stringify(damaged));
    await assert.rejects(retry);
    checkPending();
    stage(saved.payload);
    const outside=sample.slice(2).reverse();
    f.write(photo,outside);
    await assert.rejects(retry);
    checkPending();
    assert.deepEqual(readBytes(f,photo),outside);
    assert.deepEqual(readBytes(f,dest),sample);
    f.write(photo,sample.slice(2));
    await retry();
    const s=await f.open({apply:true});
    await checkGroup(f,s.client,edit,true);
    await (await s.client.submit(ops,{mutationId})).confirmed;
  });

  test('recovers every member of an interrupted file group via '+recovery,async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    const before=['before-prepare','prepared','published','install-0','install-1',
      'backup-2','install-3','backup-4','install-5','backup-6'];
    const after=['committed','release-new','retired','before-identity','during-identity','before-commit','identity'];
    for(const point of before.concat(after)){
      const f=groupFixture(t);
      const setup=await f.open();
      const edit=await groupEdit(setup.client);
      await setup.close();
      const {mutationId,ops}=edit;
      interrupt(f,point,[request(1,'submit',sdk.wire.submitParams.enc({mutationId,ops}))]);
      if(recovery==='wasm'){
        const other=await LocalFolder.open(f.folder,null,{backend:'wasm'});
        await other.close();
      }
      const s=await f.open({apply:true});
      await checkGroup(f,s.client,edit,after.includes(point));
      await (await s.client.submit(ops,{mutationId})).published;
      await checkGroup(f,s.client,edit,true);
      await s.close();
    }
  });
}

test('rejects a stale final member or outside edit before publishing any file or note',async t=>{
  const f=fixture(t,{[map]:sample,'Other.md':'before\n'});
  const s=await f.open({apply:true}),c=s.client;
  const old=await c.files.get({path:map});
  const move={kind:'file_move',id:old.id,from:map,to:'new.jpg',updateRefs:true,ifRevision:old.digest};
  const note=await c.get({path:'Other.md'});
  const del={kind:'delete',id:note.id,ifRevision:'sha256:'+'0'.repeat(64)};
  await assert.rejects((await c.submit([move,del])).confirmed,{code:'conflict'});
  assert.equal((await c.files.get(old.id)).path,map);
  assert.deepEqual(readBytes(f,map),sample);
  assert.match(f.read('Log.md'),/maps\/Loch\.JPG/);
  assert.equal(f.read('Other.md'),'before\n');
  const mutationId=sdk.uuidv7();
  f.write('Other.md','changed outside\n');
  await assert.rejects(()=>c.submit([move],{mutationId}),{code:'conflict',reason:'concurrent_modification'});
  assert.equal(f.read('Other.md'),'changed outside\n');
  assert.deepEqual(readBytes(f,map),sample);
  const changed=sample.slice(1);
  f.write(map,changed);
  await assert.rejects((await c.submit([move],{mutationId})).confirmed,{code:'conflict'});
  await assert.rejects((await c.files.delete(old,{ifRevision:old.digest})).confirmed,{code:'conflict'});
  assert.deepEqual(readBytes(f,map),changed);
  assert.equal(f.read('Log.md'),'See ![[maps/Loch.JPG|300]] and [map](maps/Loch.JPG).\n');
  assert.throws(()=>readBytes(f,'new.jpg'),{code:'ENOENT'});
  const current=await c.files.get(old.id);
  await (await c.files.move(current,'new.jpg',{mutationId:sdk.uuidv7(),ifRevision:current.digest})).confirmed;
  assert.deepEqual(readBytes(f,'new.jpg'),changed);
  assert.equal(f.read('Log.md'),'See ![[/new.jpg|300]] and [map](new.jpg).\n');
  const moved=await c.get({path:'Log.md'},{include:{links:true}});
  assert.deepEqual(moved.links.map(link=>link.resolution.target),[current.id,current.id]);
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

test('a record cannot take the identity of a discovered or uploaded file',async t=>{
  const f=fixture(t,{[map]:sample});
  const first=await f.open({apply:true});
  const existing=await first.client.files.get({path:map});
  const file=await first.client.files.upload('maps/Coast.jpg',sample);
  await file.confirmed;
  const uploaded=await first.client.files.get({path:'maps/Coast.jpg'});
  assert.equal(uploaded.id,file.fileId);
  for(const fixture of [existing,uploaded]){
    assert.equal(fixture.id[14],'8');
    const ops=[{kind:'create',id:fixture.id,path:'Taken.md',body:'test'}];
    await assert.rejects(first.client.submit(ops,{dryRun:true}),{code:'conflict'});
  }
  await first.close();
  const {client}=await f.open({apply:true});
  const cursor=(await client.changes()).cursor;
  for(const fixture of [existing,uploaded]){
    const ops=[{kind:'create',id:fixture.id,path:'Taken.md',body:'test'}];
    await assert.rejects(client.submit(ops),{code:'conflict'});
  }
  assert.equal((await client.changes({cursor})).changes.length,0);
  await assert.rejects(client.get({path:'Taken.md'}),{code:'not_found'});
  assert.deepEqual(await client.files.download(existing.id),sample);
  assert.deepEqual(await client.files.download(uploaded.id),sample);
  const id='00000000-0000-8000-8000-000000000000';
  await (await client.submit([{kind:'create',id,path:'Other.md',body:'ok'}])).published;
  assert.equal((await client.get({path:'Other.md'})).id,id);
});
