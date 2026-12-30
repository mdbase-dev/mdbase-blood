import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture} from './stdio-fixture.mjs';

const feature='submit-external-source-v1';
const tasks=`---
kind: mdbase.type
name: task
match:
  path_glob: "tasks/**/*.md"
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title]
    properties:
      id: { type: string }
      title: { type: string }
      dateCreated: { type: string }
      dateModified: { type: string }
lifecycle:
  on_create:
    set:
      id: { uuid: true }
      dateCreated: { now: true }
      dateModified: { now: true }
  on_update:
    set:
      dateModified: { now: true }
---
`;
const fixture=t=>folderFixture(t,{
  'mdbase.yaml':'spec_version: "0.3.0"\nname: Imports\n',
  '_types/task.md':tasks,
});
const path='tasks/desk.md', doc="---\r\nid: mine\r\ntitle: 'Draft'  # imported\r\ndateCreated: '2012-05-30'\r\ndateModified: '2014-01-01'\r\n---\r\nBody stays.\r\n";
const options={source:'external',include:{document:true,body:true}};

const recordView = r=>[r.id,r.path,r.revision,r.document];
const decision = r=>({state:r.state,status:r.status,seq:r.seq,code:r.problem?.code,reason:r.problem?.reason,recovery:r.problem?.recovery,
  message:r.problem?.message,details:r.problem?.details,issues:r.problem?.issues,published:r.published});
const read=(c,id)=>c.get(id,{include:{document:true}});

async function mirrorCases(t,exe) {
  const f=fixture(t);
  const open=()=>f.open({binary:exe,apply:true});
  const first=await open();
  const c=first.client;
  assert.ok(c.hello.features.includes(feature));
  const results=[];
  const id=sdk.uuidv7(),mutationId=sdk.uuidv7();
  const original={kind:'document',id,new:{path,doc}};
  const dry=await c.submit([original],{...options,mutationId,dryRun:true});
  assert.notEqual(dry.receipt.state,'rejected');
  assert.equal(existsSync(join(f.folder,path)),false);
  await assert.rejects(c.receipt(mutationId),{code:'not_found'});
  const imported=await c.submit([original],{...options,mutationId});
  assert.equal(imported.receipt.state,'confirmed');
  await imported.confirmed;
  assert.equal(imported.receipt.records[0].document,doc);
  const revision=sdk.revisionOf(doc);
  const loaded=await read(c,id);
  assert.deepEqual(recordView(loaded),[id,path,revision,doc]);
  assert.deepEqual(loaded.frontmatter,{id:'mine',title:'Draft',dateCreated:'2012-05-30',dateModified:'2014-01-01'});
  assert.equal(f.read(path),doc);
  results.push(decision(imported.receipt));
  // The local host binds the source mode to the existing receipt. The
  // reference replica returns the old receipt for a changed request.
  const retryApi=()=>c.submit([original],{mutationId});
  if(exe===binary)await assert.rejects(retryApi,{code:'conflict',reason:'mutation_reused'});
  else {
    const old=(await retryApi()).receipt;
    assert.equal(old.mutation,mutationId);
    assert.deepEqual(decision(old),decision(imported.receipt));
  }
  assert.equal(f.read(path),doc);

  const later=doc.replace('Draft','Published');
  const edit={kind:'document',id,base:original.new,new:{path,doc:later},ifRevision:revision};
  const invalid={kind:'document',id:sdk.uuidv7(),new:{path:'tasks/missing.md',doc:'---\nid: only\n---\n'}};
  const malformed={kind:'document',id:sdk.uuidv7(),new:{path:'tasks/broken.md',doc:'---\na: [\n---\n'}};
  const patch={kind:'update',id,patch:new Map([['title','new']])};
  const blocked=[
    [[patch],'external_op'],
    [[{kind:'create',id:sdk.uuidv7(),path:'tasks/new.md',body:'new'}],'external_op'],
    [[{kind:'delete',id}],'external_op'],
    [[{kind:'rename',id,from:path,to:'tasks/moved.md',updateRefs:false}],'external_op'],
    [[{kind:'resource_put',path:'_types/new.md',doc:tasks}],'external_op'],
    [[invalid,patch],'external_op'],
    [[{...edit,ifRevision:sdk.revisionOf('elsewhere')}],'revision'],
  ];
  for(const [ops,reason] of blocked){
    const tx=await c.submit(ops,options);
    const r=tx.receipt;
    assert.equal(r.state,'rejected');
    assert.equal(r.problem.reason,reason);
    await assert.rejects(tx.confirmed,{code:r.problem.code});
    assert.equal(f.read(path),doc);
    assert.equal(existsSync(join(f.folder,invalid.new.path)),false);
    results.push(decision(r));
  }
  // The same missing required field blocks an ordinary API write.
  const preview=await c.submit([invalid],{dryRun:true,validation:'error'});
  assert.equal(preview.receipt.state,'rejected');
  assert.equal(preview.receipt.problem.code,'invalid_record');
  assert.equal(existsSync(join(f.folder,invalid.new.path)),false);

  // External mirroring preserves unparseable source and incomplete fields.
  const raw={kind:'document',id:sdk.uuidv7(),new:{path:'tasks/bytes.md',doc:"\ufeff---\r\ntitle: 'É' # case\r\n---\r\n雪🕯"}};
  for(const op of [raw,invalid,malformed,edit]){
    const tx=await c.submit([op],{...options,validation:'error'});
    assert.equal(tx.receipt.state,'confirmed',JSON.stringify(tx.receipt.problem));
    await tx.confirmed;
    const next=await read(c,op.id);
    assert.deepEqual(recordView(next),[op.id,op.new.path,sdk.revisionOf(op.new.doc),op.new.doc]);
    assert.equal(f.read(op.new.path),op.new.doc);
    results.push(decision(tx.receipt));
  }
  await first.close();
  const second=await open();
  const after=second.client;
  assert.deepEqual(recordView(await read(after,id)),[id,path,sdk.revisionOf(later),later]);
  for(const op of [raw,invalid,malformed]){
    assert.equal((await read(after,op.id)).document,op.new.doc);
    assert.equal(f.read(op.new.path),op.new.doc);
  }
  const retried=await after.submit([original],{...options,mutationId});
  assert.equal(retried.receipt.state,'confirmed');
  assert.equal(f.read(path),later);
  const remove={kind:'document',id,base:edit.new,ifRevision:sdk.revisionOf(later)};
  const removed=await after.submit([remove],options);
  assert.equal(removed.receipt.state,'confirmed');
  await removed.confirmed;
  assert.equal(existsSync(join(f.folder,path)),false);
  results.push(decision(removed.receipt));

  // Normal API writes continue to apply the configured lifecycle rules.
  const fresh={kind:'document',id:sdk.uuidv7(),new:{path:'tasks/api.md',doc}};
  const normal=await after.submit([fresh],{include:options.include});
  assert.equal(normal.receipt.state,'confirmed');
  const generated=await read(after,fresh.id);
  assert.notEqual(generated.document,doc);
  assert.notEqual(generated.frontmatter.id,'mine');
  assert.notEqual(generated.frontmatter.dateCreated,'2012-05-30');
  assert.notEqual(generated.frontmatter.dateModified,'2014-01-01');
  assert.equal(f.read(fresh.new.path),generated.document);
  results.push(decision(normal.receipt));
  await second.close();
  return results;
}

test('local external documents preserve bytes, enforce guards and stay separate from API writes',async t=>{
  const blood=await mirrorCases(t,binary);
  if(process.env.MDBASE_REFERENCE_STDIO){
    assert.deepEqual(blood,await mirrorCases(t,process.env.MDBASE_REFERENCE_STDIO));
  }
});

test('a read-only local peer cannot negotiate external writes',async t=>{
  const f=fixture(t),host=await f.open();
  const c=host.client;
  assert.equal(c.hello.features.includes(feature),false);
  const create={kind:'document',id:sdk.uuidv7(),new:{path,doc}};
  await assert.rejects(c.submit([create],options),{code:'forbidden',reason:'read_only'});
  assert.equal(existsSync(join(f.folder,path)),false);
  await host.close();
});
