// Use the production SDK without a substitute transport or file API.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {linkSync,readFileSync,renameSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {folderFixture} from './stdio-fixture.mjs';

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
