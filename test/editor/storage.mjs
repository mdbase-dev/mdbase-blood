// Headless exercise of the real SDK over independent IndexedDB handles.
// The Chrome rehearsal runs against the browser's IndexedDB implementation.
import 'fake-indexeddb/auto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {wasmEngine} from '../../lib/index.mjs';
import {openBrowserFiles,openBrowserReplicas} from '../../lib/browser.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const bytes=readFileSync('../../build/mdbase.wasm');
const engine=await wasmEngine(bytes);
const input=new Uint8Array([0,12,13,128,255]);
const key=sdk.revisionOf(input);

test('independent handles publish an immutable object exactly once, then reopen it',async()=>{
  const database=sdk.uuidv7();
  const a=await openBrowserFiles({database}),b=await openBrowserFiles({database});
  assert.equal(await a.has(key),false);
  assert.equal(await b.get(key),undefined);
  await assert.rejects(()=>a.put(key,input.slice(1)),{code:'content_mismatch'});
  await Promise.all([a.put(key,input),b.put(key,input)]);
  a.close();b.close();
  const c=await openBrowserFiles({database});
  assert.equal(await c.has(key),true);
  const view=await c.get(key);
  assert.deepEqual(view,input);
  view.fill(1);
  assert.deepEqual(await c.get(key),input);
  c.close();
});

test('a saved offline upload and backlink survive losing every client handle',async()=>{
  const database=sdk.uuidv7(),collection=sdk.uuidv7(),device=sdk.uuidv7();
  const initial={files:{'Index.md':'![Photo](assets/A.png)\n'}};
  async function start(first){
    const db=await openBrowserReplicas(bytes,{database});
    const files=await openBrowserFiles({database});
    const peer=first?await db.create('desk',{collection,device,initial}):await db.open('desk');
    const log=first?await db.createLog('history',{collection,initial}):await db.openLog('history');
    const host=await openSdkHost(sdk,engine,peer,{log,online:false,files});
    const client=await host.client();
    return {host,client,close:async()=>{
      for(const o of [client,host,peer,log,files,db])await o.close();
    }};
  }
  const a=await start(true);
  const up=await a.client.files.upload('assets/A.png',input);
  assert.equal(up.state,'pending');
  await a.close();
  const b=await start(false);
  const queue=await b.client.pendingWrites();
  assert.equal(queue[0].receipt.mutation,up.mutationId);
  assert.deepEqual(await b.client.files.download(up.fileId),input);
  await b.host.sync();
  const file=await b.client.files.get(up.fileId);
  assert.equal(file.state,'materialized');
  await (await b.client.files.move(file,'assets/B.png',{updateRefs:true})).confirmed;
  await b.close();
  const c=await start(false);
  assert.equal((await c.client.pendingWrites()).length,0);
  const note=await c.client.get({path:'Index.md'},{include:{body:true,links:true}});
  assert.equal(note.body,'![Photo](assets/B.png)\n');
  assert.equal(note.links[0].resolution.target,up.fileId);
  assert.deepEqual(await c.client.files.download(up.fileId),input);
  await c.close();
});

import {openLibrary,inspectFolder} from './library.mjs';
import {unzipSync,strFromU8} from 'fflate';
function file(name,data){
  const file=new File([data],name.split('/').at(-1),{lastModified:12345});
  Object.defineProperty(file,'webkitRelativePath',{value:'Local/'+name});
  return file;
}
test('import a copied folder, preserve attachment bytes and reopen an edited Markdown export',async()=>{
  const database=sdk.uuidv7();
  const input=inspectFolder([file('A.md','Here is [the photo](files/photo.jpg).\n'),
    file('files/photo.jpg',new Uint8Array([0,128,255])),file('.obsidian/settings.json','private')]);
  assert.equal(input.ignored,1);
  const lib=await openLibrary(bytes,{database});
  await lib.fromFolder('Trip',input);
  assert.equal((await lib.list())[0].label,'Trip');
  await assert.rejects(()=>lib.create('trip'),/already/);
  const a=await lib.open('Trip');
  const note=await a.client.get({path:'A.md'},{include:{links:true}});
  assert.equal(note.links[0].resolution.kind,'file');
  await a.client.update(note.id,{patch:{priority:2}},{wait:'confirmed'});
  const portable=await a.history();
  const exported=unzipSync(await a.folderZip());
  assert.deepEqual(Object.keys(exported).sort(),['A.md','files/photo.jpg']);
  assert.deepEqual([...exported['files/photo.jpg']],[0,128,255]);
  assert.match(strFromU8(exported['A.md']),/priority: 2/);
  await a.close();
  lib.close();

  const reopened=await openLibrary(bytes,{database});
  const original=await reopened.open('Trip');
  assert.equal(await original.history(),portable);
  await original.close();
  await reopened.fromLog('Second desk',portable);
  const other=await reopened.open('Second desk');
  assert.equal((await other.client.get(note.id)).frontmatter.priority,2);
  assert.equal(await other.history(),portable);
  await other.close();
  await assert.rejects(()=>reopened.fromLog('Damaged',portable.replace('photo.jpg','wrong.jpg')));
  assert.equal((await reopened.list()).length,2);
  reopened.close();

  const isolated=await openLibrary(bytes,{database:sdk.uuidv7()});
  await assert.rejects(()=>isolated.fromLog('Missing files',portable),/attachment bytes/);
  assert.equal((await isolated.list()).length,0);
  await isolated.create('Trip');
  const blank=await isolated.open('Trip');
  assert.equal((await blank.client.query({})).records.length,0);
  await blank.close();
  isolated.close();
});
test('a folder import refuses ambiguous names, escaping paths and invalid UTF-8',async()=>{
  assert.throws(()=>inspectFolder([file('A.md',''),file('a.md','')]),/same name/);
  assert.throws(()=>inspectFolder([file('path\\bad.md','')]),/Unsupported/);
  assert.throws(()=>inspectFolder([file('../bad.md','')]),/Choose|Unsupported/);
  const lib=await openLibrary(bytes,{database:sdk.uuidv7()});
  await assert.rejects(()=>lib.fromFolder('Bad',inspectFolder([file('A.md',new Uint8Array([255]))])));
  assert.deepEqual(await lib.list(),[]);
  lib.close();
});


test('one verified backup carries old and new attachment bytes into an empty browser',async t=>{
  const left=await openLibrary(bytes,{database:sdk.uuidv7()});
  const right=await openLibrary(bytes,{database:sdk.uuidv7()});
  const opened=[];
  t.after(async()=>{for(const h of opened)await h.close();left.close();right.close();});
  await left.fromFolder('Photos',inspectFolder([file('A.md','![Photo](figure.bin)\n'),file('figure.bin',input)]));
  const a=await left.open('Photos');opened.push(a);
  const photo=(await a.client.files.listPage({})).files[0];
  const newBytes=new Uint8Array([255,1,0,0,14,41]);
  await (await a.client.files.upload('figure.bin',newBytes,{fileId:photo.id,ifRevision:photo.digest})).confirmed;
  const id=(await a.client.get({path:'A.md'})).id;
  await a.client.update(id,{patch:{source:'original'}},{wait:'confirmed'});
  const backup=await a.backup();
  const damaged=backup.slice();damaged[damaged.length-33]^=1;
  await assert.rejects(()=>right.fromLog('Broken',damaged),{code:'backup_mismatch'});
  assert.equal((await right.list()).length,0);
  await right.fromLog('Restored',backup);
  const b=await right.open('Restored');opened.push(b);
  assert.deepEqual(await b.client.files.download(photo.id),newBytes);
  assert.equal((await b.client.get(id)).frontmatter.source,'original');
  assert.deepEqual(await b.backup(),backup);
  assert.equal(await b.history(),await a.history());
  await (await a.client.files.delete(photo.id)).confirmed;
  await a.client.update(id,{patch:{source:'second'}},{wait:'confirmed'});
  await (await a.client.files.upload('next.jpg',input.slice(1))).confirmed;
  const next=await a.backup();
  const bare=await a.history();
  await assert.rejects(()=>b.review(bare),/attachment bytes/);
  const plan=await b.review(next);
  assert.equal(plan.added,3);
  assert.deepEqual(plan.changes.map(c=>c.kind).sort(),['Added','Changed','Removed']);
  assert.equal((await b.client.get(id)).frontmatter.source,'original');
  assert.equal((await plan.apply()).added,3);
  assert.equal((await b.client.get(id)).frontmatter.source,'second');
  const copy=unzipSync(await b.folderZip());
  assert.deepEqual(copy['next.jpg'],input.slice(1));
  assert.equal(copy['figure.bin'],undefined);
  assert.deepEqual(await b.backup(),next);
  await assert.rejects(()=>b.review(next),/already/);
  await assert.rejects(()=>b.review(backup),{code:'diverged'});
  await assert.rejects(()=>plan.apply(),/changed/);
});

test('a reviewed extension cannot displace a later edit from a different tab',async t=>{
  const database=sdk.uuidv7();
  const first=await openLibrary(bytes,{database});
  const second=await openLibrary(bytes,{database});
  const opened=[];
  t.after(async()=>{for(const h of opened)await h.close();first.close();second.close();});
  await first.create('Local',{'Field.md':'start'});
  const a=await first.open('Local');opened.push(a);
  await first.fromLog('Remote',await a.history());
  const remote=await first.open('Remote');opened.push(remote);
  const id=(await remote.client.get({path:'Field.md'})).id;
  await remote.client.update(id,{body:'on the other device'},{wait:'confirmed'});
  const wire=await remote.history(),plan=await a.review(wire);
  assert.deepEqual(plan.changes,[{path:'Field.md',kind:'Changed'}]);
  const b=await second.open('Local');opened.push(b);
  await b.client.update(id,{body:'in the second tab'},{wait:'confirmed'});
  await assert.rejects(()=>plan.apply(),/changed/);
  assert.equal(await a.history(),await b.history());
  assert.equal((await a.client.get(id,{include:{body:true}})).body,'in the second tab');
  await assert.rejects(()=>a.review(wire),{code:'diverged'});
  await first.create('Unrelated');
  const other=await first.open('Unrelated');opened.push(other);
  await assert.rejects(()=>other.review(wire),/another collection/);
});

test('the same Wasm policy handles custom extensions, oversized notes, unsafe paths and nested roots',async t=>{
  const lib=await openLibrary(bytes,{database:sdk.uuidv7()});
  t.after(()=>lib.close());
  const large=new Uint8Array((1<<20)+2).fill(97);
  const plan=inspectFolder([file('mdbase.yaml','spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, todo]\n'),
    file('X.todo','a short note\n'),file('Big.todo',large),file('Build/node_modules/tool.js','code'),
    file('private/mdbase.yaml','settings'),file('private/secret.md','unrelated'),file('.hidden','cache')]);
  assert.equal(plan.ignored,4);
  assert.throws(()=>inspectFolder([file('Map.md',''),file('MAP.md/B.md','')]),/directory/);
  await assert.rejects(()=>lib.fromFolder('Bad',inspectFolder([file('AUX.md','')])),/unsafe_backup_path/);
  await lib.fromFolder('Trips',plan);
  const a=await lib.open('Trips');
  t.after(()=>a.close());
  const note=await a.client.get({path:'X.todo'},{include:{body:true}});
  assert.equal(note.body,'a short note\n');
  const archive=JSON.parse(await a.history());
  assert.equal(Object.values(archive.initial.objects)[0].kind,'unindexed_markdown');
  const exported=unzipSync(await a.folderZip());
  assert.deepEqual(Object.keys(exported).sort(),['Big.todo','X.todo','mdbase.yaml']);
  assert.deepEqual(exported['Big.todo'],large);
});

import {ids,phase,phases} from './shared-files.mjs';
test('two IndexedDB replicas exchange files, resume and preserve both historical versions',async()=>{
  const keys=ids(),heads=[];
  const wasm=await WebAssembly.compile(bytes);
  for(const step of phases)heads.push((await phase(wasm,keys,step)).seq);
  assert.deepEqual(heads,[0,1,1,1,1,3,3,3]);
});
