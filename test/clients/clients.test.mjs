import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture} from './stdio-fixture.mjs';
import {loadPage} from './frame.mjs';
import {borrowedRecords} from './borrowed-records.mjs';
import {nativeReaderFiles} from './native-files.mjs';
import {NextWriterRecords} from './next-records.mjs';

const tasks=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');
const config='spec_version: "0.3.0"\nname: Manuscripts\n';
const fixture=(t,extra={})=>folderFixture(t,{'mdbase.yaml':config,'_types/task.md':tasks,...extra});
const open=(f,exe)=>f.open({binary:exe,apply:true});
const include={document:true,body:true,links:true,effective:true};
const document=(c,id)=>c.get(id,{include});
const revision=sdk.revisionOf;
const path='Draft.md';
const doc="---\r\ntype: task\r\ntitle: 'Original'  # keep\r\nstatus: open\r\ncreated: '2001-01-01T00:00:00Z'\r\n---\r\nObserved 🕯\r\n";

async function until(check,message){
  const stop=Date.now()+10000;
  for(;;){
    if(await check())return;
    if(Date.now()>=stop)assert.fail(message);
    await wait(15);
  }
}
async function lease(client,owner,chapter){
  const records=new NextWriterRecords(client,owner.signal);
  const result=await records.open(chapter,{autosave:false});
  if(!result.ok)assert.fail(JSON.stringify(result.problem));
  return result.value;
}

function both(title,fn){
  for(const [name,exe] of [['blood',binary],['connect',process.env.MDBASE_REFERENCE_STDIO]]){
    if(exe)test(name+' · '+title,{timeout:90000},t=>fn(t,exe));
  }
}

both('Obsidian preserves observed bytes, including stale and rejected retries',async(t,exe)=>{
  const f=fixture(t);
  const session=await open(f,exe);
  const page=await loadPage(t,session);
  const {call}=page;
  const created=await call('create',path,doc,'external');
  assert.equal(created.via,'receipt');
  assert.equal(created.path,path);
  assert.equal(created.revision,revision(doc));
  const first=await call('get',created.id);
  assert.equal(first.document,doc);
  assert.equal(first.confirmed,true);
  assert.equal(f.read(path),doc);
  const base={path,doc};
  const next={path,doc:doc.replace('Original','Revised')};
  const updated=await call('replace',created.id,base,next,created.revision);
  assert.equal(updated.revision,revision(next.doc));
  assert.equal(updated.id,created.id);
  assert.equal(f.read(path),next.doc);
  await assert.rejects(call('replace',created.id,base,{path,doc:'stale\n'},created.revision),{code:'conflict'});
  assert.equal(f.read(path),next.doc);
  const invalid=await call('create','Incomplete.md','---\ntype: task\nstatus: unknown\n---\n','external');
  assert.equal((await call('get',invalid.id)).document,'---\ntype: task\nstatus: unknown\n---\n');
  // Normal writes still run lifecycle. The page should read changed bytes back.
  const api=await call('create','Fresh.md',doc.replace('Original','Fresh'),'api');
  assert.ok(api.document);
  assert.equal(api.document,f.read('Fresh.md'));
  assert.notEqual(api.revision,created.revision);
  assert.notEqual((await document(session.client,api.id)).frontmatter.created,'2001-01-01T00:00:00Z');
  const all=await call('all');
  assert.equal(all.length,3);
  assert.deepEqual(new Set(all.map(r=>r.id)),new Set([created.id,invalid.id,api.id]));
  for(const r of all)assert.equal(r.document,f.read(r.path));
  const resources=await call('resourcesAll');
  assert.equal(resources.find(r=>r.path==='_types/task.md').document,tasks);
  page.close();
  await session.close();
  const again=await open(f,exe);
  assert.equal((await document(again.client,created.id)).document,next.doc);
  assert.equal((await document(again.client,invalid.id)).path,'Incomplete.md');
  await again.close();
});

both('Writer edits an Obsidian import, Reader observes it, and a fresh session sees the same identity',async(t,exe)=>{
  const f=fixture(t), session=await open(f,exe);
  const {client}=session, page=await loadPage(t,session);
  const chapter='Writing/Chapter.md';
  const original='---\ntitle: Chapter\ncustom: untouched\n---\nFirst version.\n';
  const {id}=await page.call('create',chapter,original,'external');
  const owner=new AbortController();
  t.after(()=>owner.abort());
  const reader=borrowedRecords(client,()=>true,owner.signal);
  assert.equal((await document(reader,id)).document,original);
  const edit=await lease(client,owner,chapter);
  assert.equal(edit.session.getSnapshot().body,'First version.\n');
  edit.session.setBody('Second version. See [[Reference]].\n');
  edit.session.patchFrontmatter({title:'Revised chapter',tags:['ink','pencil']});
  const flushed=await edit.session.flush({timeoutMs:10000});
  assert.ok(flushed.ok,JSON.stringify(flushed));
  await until(()=>edit.session.getSnapshot().state==='saved','Writer did not observe its save');
  edit.release();
  const r=await document(reader,id);
  assert.deepEqual(r.frontmatter,{title:'Revised chapter',custom:'untouched',tags:['ink','pencil']});
  assert.equal(r.body,'Second version. See [[Reference]].\n');
  assert.equal(r.document,f.read(chapter));
  assert.equal((await page.call('get',id)).revision,r.revision);
  const found=await page.call('at',['No file here.md',chapter]);
  assert.equal(found.length,1);
  assert.equal(found[0].kind,'record');
  assert.equal(found[0].document,r.document);
  owner.abort();
  await assert.rejects(document(reader,id));
  assert.equal((await document(client,id)).revision,r.revision);
  page.close();
  await session.close();
  const again=await open(f,exe), second=new AbortController();
  const writer=new NextWriterRecords(again.client,second.signal);
  assert.equal((await writer.read(chapter)).id,id);
  second.abort();
  await assert.rejects(writer.read(chapter),{name:'AbortError'});
  await again.close();
});

both('a real external change meets a dirty Writer record and survives until deliberate resolution',async(t,exe)=>{
  const f=fixture(t,{[path]:'Original.\n'}),session=await open(f,exe);
  const owner=new AbortController();
  t.after(()=>owner.abort());
  const edit=await lease(session.client,owner,path);
  const {session:record}=edit;
  record.setBody('Writer draft.\n');
  f.write(path,'Saved outside.\n');
  await session.refresh();
  await until(()=>record.getSnapshot().state==='conflict','Writer did not surface a conflicting edit');
  const s=record.getSnapshot();
  assert.equal(s.body,'Writer draft.\n');
  assert.equal(s.remote.body,'Saved outside.\n');
  assert.equal((await record.flush({timeoutMs:200})).ok,false);
  assert.equal(f.read(path),'Saved outside.\n');
  record.resolve({body:'Both decisions.\n'});
  const flushed=await record.flush({timeoutMs:10000});
  assert.ok(flushed.ok,JSON.stringify(flushed));
  await until(()=>record.getSnapshot().state==='saved','Writer did not finish merging');
  assert.equal(f.read(path),'Both decisions.\n');
  edit.release();
  owner.abort();
  await session.close();
});

const attachment='Sources/Ink.bin';
const uploadBytes=Uint8Array.from({length:262241},(_,i)=>(i*7+i%31)&255);
if(process.env.MDBASE_REFERENCE_STDIO)test('connect · local-only storage requires an enrolled writer for a Reader upload',async t=>{
  const f=fixture(t),session=await open(f,process.env.MDBASE_REFERENCE_STDIO);
  const files=nativeReaderFiles(session.client,()=>true);
  await assert.rejects(files.upload(attachment,new Blob([uploadBytes])),{code:'unavailable',message:/writing device is not enrolled/});
  assert.equal(existsSync(join(f.folder,attachment)),false);
  await session.close();
});

test('blood · Reader and Obsidian exchange attachment bytes, reject a stale version and keep identity on move',{timeout:90000},async t=>{
  const exe=binary;
  const f=fixture(t), session=await open(f,exe);
  const page=await loadPage(t,session);
  let current=true;
  const files=nativeReaderFiles(session.client,()=>current);
  const name=attachment,moved='Sources/Revised.bin',bytes=uploadBytes;
  const source=await files.upload(name,new Blob([bytes]));
  const listed=await Array.fromAsync(files.list({contentDigests:[source.digest]}));
  assert.deepEqual(listed.map(f=>f.id),[source.id]);
  const view=await page.call('fileGet',source.id);
  assert.equal(view.path,name);
  assert.equal(view.digest,source.digest);
  assert.equal(view.confirmed,true);
  const download=await page.call('downloadOpen',source.id);
  const chunks=[];
  for(;;){
    const part=await page.call('downloadNext',download);
    if(part.done)break;
    chunks.push(part.bytes);
  }
  await page.call('downloadClose',download);
  assert.deepEqual(Buffer.concat(chunks),Buffer.from(bytes));
  const changed=new Uint8Array([0,255,42,4,19]);
  const intent={mutationId:sdk.uuidv7(),transferId:sdk.uuidv7()};
  const replace=()=>page.call('upload',name,changed,source.id,source.digest,intent);
  const [edited,joined]=await Promise.all([replace(),replace()]);
  assert.deepEqual(edited,joined);
  await page.call('uploadForget',intent.transferId);
  assert.deepEqual(await replace(),edited);
  assert.equal(edited.id,source.id);
  assert.notEqual(edited.digest,source.digest);
  await assert.rejects(files.download(source),{code:'conflict',reason:'file_revision_changed'});
  const updated=await files.get(source.id);
  assert.deepEqual(new Uint8Array(await (await files.download(updated)).arrayBuffer()),changed);
  const move=await page.call('fileMove',source.id,moved,edited.digest);
  assert.equal(move.id,source.id);
  assert.equal(move.confirmed,true);
  assert.equal(existsSync(join(f.folder,name)),false);
  assert.deepEqual(readFileSync(join(f.folder,moved)),Buffer.from(changed));
  current=false;
  await assert.rejects(files.get(source.id),{code:'cancelled'});
  page.close();
  await session.close();
  const after=await open(f,exe);
  const other=await loadPage(t,after);
  const inventory=await other.call('filesAll');
  assert.equal(inventory.length,1);
  assert.equal(inventory[0].id,source.id);
  assert.equal(inventory[0].path,moved);
  assert.equal(inventory[0].confirmed,true);
  await other.call('fileDelete',source.id,edited.digest);
  assert.equal(existsSync(join(f.folder,moved)),false);
  other.close();
  await after.close();
});
