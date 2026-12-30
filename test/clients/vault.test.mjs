// The upstream test harness supplies only the Obsidian filesystem, UI stubs,
// and queued pass(). Both native.call and the page use the production bridge.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,readFileSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {binary,folderFixture} from './stdio-fixture.mjs';
import {loadPage} from './frame.mjs';

const {fixture:plugin}=await import(pathToFileURL(join(process.cwd(),'test/native/sync-fixture.mjs')));
// The upstream Obsidian parseYaml fixture reads JSON (also valid YAML).
const config=JSON.stringify({spec_version:'0.3.0',name:'Shared drafts'})+'\n';
const create=(t,extra={})=>folderFixture(t,{'mdbase.yaml':config,...extra});
const at=(f,path)=>join(f.root??f.folder,path);
const exists=(f,path)=>existsSync(at(f,path));
const bytes=(f,path)=>readFileSync(at(f,path));
const note='Drafts/Candle.md';
const first="---\r\ntitle: 'Original'  # preserve\r\n---\r\nSentences 🕯\r\n";
function vault(t){
  const v=plugin(t);
  // Reuse this device's actual vault and journal across page reconnects.
  const sync=async(session,paths,failures=[])=>{
    const page=await loadPage(t,session);
    page.attach(v.native);
    try{
      await v.pass(false,paths?new Set(paths):undefined);
      await v.native.jobs;
      assert.deepEqual(Object.keys(v.native.data.pathFailures??{}),failures,JSON.stringify(v.native.data.pathFailures));
    }finally{
      page.close();
      v.native.bridge=null;
      v.native.frame=null;
    }
    assert.equal(v.native.calls.size,0);
  };
  return {...v,sync};
}
function hosts(title,fn){
  for(const [name,exe] of [['blood',binary],['connect',process.env.MDBASE_REFERENCE_STDIO]]){
    if(exe)test(name+' · '+title,{timeout:90000},t=>fn(t,exe));
  }
}

hosts('two vaults reconcile a note through the page and retain it after host restart',async(t,exe)=>{
  const f=create(t),a=vault(t),b=vault(t);
  const session=await f.open({binary:exe,apply:true});
  a.put(note,first);
  await a.sync(session);
  assert.equal(f.read(note),first);
  const id=a.native.data.paths[note].id;
  await b.sync(session);
  assert.equal(b.read(note),first);
  assert.equal(b.native.data.paths[note].id,id);
  const second=first.replace('Original','Reviewed');
  b.put(note,second);
  await b.sync(session,[note]);
  assert.equal(f.read(note),second);
  await session.close();
  const after=await f.open({binary:exe,apply:true});
  await a.sync(after,[note]);
  assert.equal(a.read(note),second);
  assert.equal(a.native.data.paths[note].id,id);
  assert.equal(a.native.data.paths[note].revision,b.native.data.paths[note].revision);
  await after.close();
});

const moved='Drafts/Window.md';
const remove=(v,p)=>unlinkSync(at(v,p));
const rename=(v,p,q)=>renameSync(at(v,p),at(v,q));
const versions=async v=>(await v.native.localPaths()).filter(p=>p.endsWith('.md')).map(v.read).sort();
async function pair(t,exe){
  const f=create(t),a=vault(t),b=vault(t);
  const session=await f.open({binary:exe,apply:true});
  a.put(note,first);
  await a.sync(session);
  await b.sync(session);
  assert.equal(b.read(note),first);
  const id=a.native.data.paths[note].id;
  assert.equal(b.native.data.paths[note].id,id);
  return {f,a,b,id,session};
}

hosts('a clean vault rename retains the note ID and a later deletion does not resurrect it',async(t,exe)=>{
  const {f,a,b,id,session}=await pair(t,exe);
  rename(a,note,moved);
  await a.sync(session);
  assert.equal(f.read(moved),first);
  assert.equal(exists(f,note),false);
  await b.sync(session);
  assert.equal(exists(b,note),false);
  assert.equal(b.read(moved),first);
  assert.equal(b.native.data.paths[moved].id,id);
  remove(b,moved);
  await b.sync(session);
  await a.sync(session);
  assert.equal(exists(a,moved),false);
  assert.equal(exists(f,moved),false);
  assert.deepEqual(await versions(a),[]);
  assert.deepEqual(await versions(b),[]);
  await session.close();
});

for(const kind of ['simultaneous edits','deletion and edit','rename and edit','edit and rename','rename with competing edits']){
  hosts('versions survive '+kind+' while a vault is offline',async(t,exe)=>{
    const {f,a,b,session}=await pair(t,exe);
    const remote=first.replace('Original','At desk');
    const offline=first.replace('Original','On train');
    if(kind==='deletion and edit')remove(a,note);
    else if(kind==='rename and edit')rename(a,note,moved);
    else if(kind==='rename with competing edits'){
      rename(a,note,moved);
      await a.sync(session);
      a.put(moved,remote);
    }else a.put(note,remote);
    if(kind==='edit and rename')rename(b,note,moved);
    else b.put(note,offline);
    await a.sync(session);
    if(kind==='deletion and edit')assert.equal(exists(f,note),false);
    else if(kind==='rename and edit')assert.equal(f.read(moved),first);
    else if(kind==='rename with competing edits')assert.equal(f.read(moved),remote);
    else assert.equal(f.read(note),remote);
    await session.close();
    const after=await f.open({binary:exe,apply:true});
    await b.sync(after);
    const expected=[kind==='edit and rename'?first:offline];
    if(kind==='rename and edit'){
      // Identity joins the snapshots. Only one device edited the content.
      assert.equal(b.read(moved),offline);
      assert.equal(exists(b,note),false);
      assert.equal(b.native.data.paths[moved].id,a.native.data.paths[moved].id);
    }else if(kind!=='deletion and edit')expected.push(remote);
    const recovered=await versions(b);
    assert.deepEqual(recovered,expected.sort());
    // Reconciliation must be idempotent and keep all distinct edits over a second pass.
    await b.sync(after);
    assert.deepEqual(await versions(b),recovered);
    await a.sync(after);
    assert.deepEqual(await versions(a),recovered);
    await after.close();
  });
}

test('blood · one large attachment crosses two vaults, moves, changes and is removed',{timeout:90000},async t=>{
  const f=create(t),a=vault(t),b=vault(t);
  const session=await f.open({apply:true});
  const path='Sources/chart.png',next='Sources/图.png';
  // Larger than the 4 MiB plugin pull size. No image parser is involved.
  const source=Buffer.alloc(4*1024*1024+1003);
  for(let i=0;i<source.length;i++)source[i]=(i*13+i%181)&255;
  a.put(path,source);
  await a.sync(session);
  assert.deepEqual(bytes(f,path),source);
  const id=a.native.data.paths[path].id;
  await b.sync(session);
  assert.deepEqual(bytes(b,path),source);
  assert.equal(b.native.data.paths[path].id,id);
  rename(b,path,next);
  await b.sync(session);
  await a.sync(session);
  assert.equal(exists(f,path),false);
  assert.equal(exists(a,path),false);
  assert.equal(a.native.data.paths[next].id,id);
  assert.deepEqual(bytes(a,next),source);
  const edited=Buffer.from([0,128,129,17,21,0,0,255]);
  a.put(next,edited);
  await a.sync(session);
  await b.sync(session);
  assert.equal(b.native.data.paths[next].id,id);
  assert.deepEqual(bytes(b,next),edited);
  remove(b,next);
  await b.sync(session);
  await a.sync(session);
  assert.equal(exists(f,next),false);
  assert.equal(exists(a,next),false);
  assert.deepEqual(Object.keys(a.native.data.uploads??{}),[]);
  assert.deepEqual(Object.keys(b.native.data.uploads??{}),[]);
  await session.close();
});

hosts('a remote move meets an unindexed local occupant and a separate new record',async(t,exe)=>{
  const {a,b,f,id,session}=await pair(t,exe);
  const occupant=first.replace('Original','Not indexed yet');
  const fresh='Drafts/Extra.md';
  b.put(moved,occupant);
  const lookup=b.native.app.vault.getAbstractFileByPath;
  b.native.app.vault.getAbstractFileByPath=p=>p===moved?null:lookup(p);
  rename(a,note,moved);
  a.put(fresh,'New page.\n');
  await a.sync(session);
  await b.sync(session);
  assert.deepEqual(await versions(b),[first,occupant,'New page.\n'].sort());
  assert.equal(b.read(fresh),'New page.\n');
  assert.equal(b.read(moved),first);
  assert.equal(b.native.data.paths[moved].id,id);
  assert.equal(f.read(moved),first);
  await session.close();
});

hosts('vault definitions travel as resources with notes kept byte for byte',async(t,exe)=>{
  const f=create(t),a=vault(t),b=vault(t);
  const session=await f.open({binary:exe,apply:true});
  const definition='_types/draft.md';
  const kind='---\nkind: mdbase.type\nname: draft\nversion: 1\nmatch:\n  where:\n    type: draft\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    required: [title]\n    properties:\n      title: {type: string}\n---\nA draft\n';
  const draft=first.replace('title:', 'type: draft\r\ntitle:');
  a.put(definition,'---\nname: draft\n---\n');
  a.put(note,draft);
  await a.sync(session,undefined,[definition]);
  const fault=a.native.data.pathFailures[definition];
  assert.equal(fault.code,'invalid_record');
  assert.equal(fault.issues[0].code,'invalid_type');
  assert.equal(exists(f,definition),false);
  assert.equal(f.read(note),draft);
  a.put(definition,kind);
  await a.sync(session);
  await b.sync(session);
  assert.equal(b.read(definition),kind);
  assert.equal(b.read(note),draft);
  const entry=await session.client.get({path:note},{include:{document:true}});
  assert.equal(entry.document,draft);
  assert.ok(entry.types.includes('draft'));
  assert.equal(a.native.data.paths[definition].kind,'resource');
  assert.equal(a.native.data.paths[note].kind,'record');
  const updated=kind.replace('A draft','A longer draft');
  b.put(definition,updated);
  await b.sync(session,[definition]);
  await a.sync(session);
  assert.equal(a.read(definition),updated);
  assert.equal(f.read(definition),updated);
  assert.equal(a.read(note),draft);
  await session.close();
});

const variant=process.env.MDBASE_UPLOAD_CASE;
const interruptions=variant?['same','replaced','both']:['same'];
for(const change of interruptions)test('blood · resume before the upload reply · '+(variant??'standard')+' · '+change, {timeout:90000},async t=>{
  const f=create(t),a=vault(t),restored=vault(t);
  const host=await f.open({apply:true});
  const path='Sources/review.pdf',source=Buffer.from([37,80,68,70,0,128,254,10]);
  a.put(path,source);
  // Snapshot the real plugin journal before NativeSync handles its successful
  // reply. Restore that snapshot in a fresh device fixture after host restart.
  // Do not synthesize a response, receipt, transfer ID, or journal entry.
  let acknowledged;
  const receive=a.native.onMessage.bind(a.native);
  a.native.onMessage=event=>{
    const result=event.data;
    if(result.type==='result'&&result.ok&&result.value?.path===path&&result.value.confirmed){
      assert.equal(acknowledged,undefined);
      cpSync(a.root,restored.root,{recursive:true});
      acknowledged=result.value;
    }
    return receive(event);
  };
  await a.sync(host);
  assert.ok(acknowledged);
  assert.deepEqual(bytes(f,path),source);
  const saved=await host.client.files.get(acknowledged.id);
  assert.ok(saved.confirmedSeq>0);
  const incoming=change!=='same'?Buffer.from([65,66,67,0,255,255,255,255]):source;
  if(change!=='same')await (await host.client.files.upload(path,incoming,{fileId:saved.id,ifRevision:saved.digest})).confirmed;
  const head=await host.client.files.get(saved.id);
  await host.close();

  const state=await restored.native.readData();
  restored.native.data=state;
  const pending=state.uploads[path];
  assert.equal(pending.hash,saved.digest);
  assert.equal(state.paths[path],undefined);
  const snapshot=restored.native.uploadPath(pending.transferId);
  assert.deepEqual(readFileSync(snapshot),source);
  const independent=Buffer.from([33,31,11,255,128,32,0,0]);
  if(change==='both')restored.put(path,independent);
  const next=await f.open({apply:true});
  await restored.sync(next);
  const sourcePaths=(await restored.native.localPaths()).filter(p=>p.endsWith('.pdf'));
  // The original plugin pairs its original hash with a newer readback
  // revision. Record the exact symptom separately, without calling it parity.
  if(variant==='original'&&change!=='same'){
    if(change==='replaced'){
      await restored.sync(next);
      assert.deepEqual(bytes(f,path),incoming);
      assert.deepEqual(bytes(restored,path),source);
      assert.equal(restored.native.data.paths[path].revision,head.digest);
      assert.equal(restored.native.data.paths[path].hash,saved.digest);
    }else{
      assert.deepEqual(bytes(f,path),independent);
      assert.deepEqual(bytes(restored,path),independent);
      assert.deepEqual(sourcePaths,[path]);
      const copies=await Array.fromAsync(next.client.files.list());
      assert.deepEqual(copies.map(row=>row.path),[path]);
      assert.equal(copies[0].id,saved.id);
      assert.ok(copies[0].confirmedSeq>head.confirmedSeq);
      assert.deepEqual(Object.keys(restored.native.data.conflictCopies??{}),[]);
    }
    await next.close();
    return;
  }
  assert.deepEqual(bytes(f,path),incoming);
  assert.deepEqual(bytes(restored,path),incoming);
  if(change==='both'){
    const kept=sourcePaths.filter(p=>p!==path);
    assert.equal(kept.length,1);
    assert.deepEqual(bytes(restored,kept[0]),independent);
    await restored.sync(next);
    assert.deepEqual(bytes(f,path),incoming);
    assert.deepEqual(bytes(restored,kept[0]),independent);
  }else assert.deepEqual(sourcePaths,[path]);
  assert.equal(restored.native.data.paths[path].id,saved.id);
  assert.equal(restored.native.data.paths[path].revision,head.digest);
  assert.equal(restored.native.data.uploads?.[path],undefined);
  assert.equal((await restored.native.readData()).uploads?.[path],undefined);
  assert.equal(existsSync(snapshot),false);
  const inventory=await Array.fromAsync(next.client.files.list());
  assert.deepEqual(inventory.filter(row=>row.path===path).map(row=>[row.id,row.confirmedSeq]),[[saved.id,head.confirmedSeq]]);
  await next.close();
});
