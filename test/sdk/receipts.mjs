// The same public SDK and Markdown fixture can exercise Connect's own
// Frames dispatcher via scripts/build-reference-stdio. No mock receipts.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture} from './stdio-fixture.mjs';

const tasks=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');
const data='---\ntype: task\ntitle: Hello\nstatus: open\n---\nA body that must not enter the receipt.\n';
const fixture=t=>folderFixture(t,{
  'mdbase.yaml':'spec_version: "0.3.0"\nname: Receipts\n',
  '_types/task.md':tasks,'a.md':data,
});
const patch=(a,status)=>({kind:'update',id:a.id,ifRevision:a.revision,patch:new Map([['status',status]])});
const notFound={code:'not_found'};

function decisions(a){
  const id=sdk.uuidv7(),missing='00000000-0000-7000-8000-000000000111';
  const bad=patch(a,'other');
  const stale={...bad,ifRevision:'sha256:'+'f'.repeat(64)};
  const create={kind:'create',path:'x.md',id,body:'not installed'};
  const typed=entries=>({...create,frontmatter:new Map([['type','task'],['title','Hello'],...entries])});
  return [
    [[bad],'invalid_record',undefined,'schema_enum'],
    [[stale],'conflict','revision'],
    [[create,stale],'conflict','revision'],
    [[{...bad,id:missing}],'not_found'],
    [[{...create,path:'a.md'}],'conflict','path_taken'],
    [[typed([])],'invalid_record',undefined,'schema_required'],
    [[typed([['status','open']])],'conflict','duplicate_value'],
    [[{...create,type:'missing'}],'invalid_request','unknown_type'],
    [[{...create,body:undefined,document:'---\nvalue: [\n---\n'}],'invalid_request','invalid_frontmatter'],
    [[{...create,path:'../no.md'}],'invalid_request','path_traversal'],
    [[{kind:'resource_put',path:'_types/bad.md',doc:'---\nbad: true\n---\n'}],
      'invalid_record',undefined,'invalid_type'],
  ];
}

const outcome=r=>({
  state:r.state,code:r.problem.code,recovery:r.problem.recovery,reason:r.problem.reason,
  message:r.problem.message,issues:r.problem.issues,details:r.problem.details,
  revision:r.problem.details?.revision,seq:r.seq,status:r.status,published:r.published,
});
async function exercise(t,host){
  const f=fixture(t);
  const first=await f.open({binary:host,apply:true});
  const c=first.client;
  const a=await c.get({path:'a.md'});
  const corrected=[patch(a,'done')];
  const receipts=[];
  for(const [ops,code,reason,issue] of decisions(a)){
    const mutationId=sdk.uuidv7();
    const preview=await c.submit(ops,{mutationId,dryRun:true});
    assert.equal(preview.receipt.state,'rejected',reason??code);
    await assert.rejects(c.receipt(mutationId),notFound);
    const write=await c.submit(ops,{mutationId});
    const receipt=write.receipt;
    assert.equal(receipt.state,'rejected');
    assert.equal(receipt.mutation,mutationId);
    assert.equal(receipt.problem.code,code);
    assert.equal(receipt.problem.reason,reason);
    if(issue)assert.ok(receipt.problem.issues.some(i=>i.code===issue));
    if(reason==='revision')assert.equal(receipt.problem.details.revision,a.revision);
    assert.equal(receipt.records,undefined);
    assert.deepEqual(outcome(preview.receipt),outcome(receipt));
    await assert.rejects(write.confirmed,{code});
    await assert.rejects(write.published,{code});
    assert.deepEqual(await c.receipt(mutationId),receipt);
    assert.deepEqual((await c.submit(ops,{mutationId})).receipt,receipt);
    receipts.push(receipt);
  }
  assert.equal(f.read('a.md'),data);
  assert.throws(()=>f.read('x.md'),{code:'ENOENT'});
  assert.throws(()=>f.read('_types/bad.md'),{code:'ENOENT'});
  await first.close();

  const second=await f.open({binary:host,apply:true});
  for(const receipt of receipts){
    const mutationId=receipt.mutation;
    assert.deepEqual(await second.client.receipt(mutationId),receipt);
    const retry=await second.client.submit(corrected,{mutationId});
    assert.deepEqual(retry.receipt,receipt);
  }
  assert.equal(f.read('a.md'),data);
  const correction=await second.client.submit(corrected,{mutationId:sdk.uuidv7()});
  assert.equal((await correction.confirmed).state,'confirmed');
  assert.equal((await second.client.get(a.id)).frontmatter.status,'done');
  await second.close();
  return receipts.map(outcome);
}

test('rejected decisions survive a new process and reserve their IDs without a partial edit',async t=>{
  const current=await exercise(t,binary);
  assert.equal(current.length,11);
  if(process.env.MDBASE_REFERENCE_STDIO){
    const reference=await exercise(t,process.env.MDBASE_REFERENCE_STDIO);
    assert.deepEqual(current,reference);
  }
});

test('damaged rejection data cannot become an accepted submit or a fresh mutation',async t=>{
  const f=fixture(t),h=await f.open({apply:true});
  const a=await h.client.get({path:'a.md'}),mutationId=sdk.uuidv7();
  const rejected=await h.client.submit([patch(a,'other')],{mutationId});
  assert.equal(rejected.receipt.state,'rejected');
  await h.close();
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'));
  try{
    const {outcome}=db.prepare('SELECT outcome FROM client_receipts WHERE mutation=?').get(mutationId);
    assert.match(outcome,/^rejected:[0-9a-f]+$/);
    assert.ok(!Buffer.from(outcome.slice(73),'hex').toString().includes('A body that must not'));
    const corrupt=outcome.slice(0,-1)+(outcome.endsWith('0')?'1':'0');
    db.prepare('UPDATE client_receipts SET outcome=? WHERE mutation=?').run(corrupt,mutationId);
  }finally{db.close()}
  const {client}=await f.open({apply:true});
  await assert.rejects(client.receipt(mutationId),{code:'internal'});
  await assert.rejects(client.submit([patch(a,'done')],{mutationId}),{code:'internal'});
  assert.equal(f.read('a.md'),data);
});
