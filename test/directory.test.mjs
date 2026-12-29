import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadEngine, openDirectory } from '../lib/node.mjs';

function demo(t) {
  const base = mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','directory-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const root = join(base,'notes');
  cpSync('examples/tasks',root,{recursive:true});
  return root;
}
const target = 'Tasks/Print maps.md';
const referer = 'Tasks/Check permits.md';
const update = {op:'update', path:target, patch:{status:'done'}};
const options = {now:()=>'2026-03-10T00:00:00Z'};

for (const backend of ['native','wasm']) {
  test(backend + ' plans once and commits the same bytes and reference edits',async t => {
    const engine = await loadEngine(backend);
    const root = demo(t);
    const original = join(root,target);
    const destination = 'Maps/Creek.md';
    const {plan, files} = openDirectory(engine,root,options);
    const edits = plan([update,{op:'rename',from:target,to:destination,update_refs:true}]);
    assert.ok(edits.valid);
    assert.deepEqual(edits.results[1].references_updated.map(x => x.path),[referer]);
    assert.equal(readFileSync(original,'utf8'),files[target]);
    assert.equal(edits.changes[target],null);
    const approved = edits.changes[destination];
    edits.changes[destination] = 'tampered after preview';
    assert.deepEqual(edits.apply(),[destination,referer,target]);
    assert.throws(edits.apply,/Already applied/);
    assert.equal(existsSync(original),false);
    const after = openDirectory(engine,root);
    assert.equal(after.files[destination],approved);
    assert.match(approved,/Keep the paper set/);
    assert.match(approved,/status: done/);
    assert.match(approved,/modified: "2026-03-10T00:00:00.000Z"/);
    assert.match(after.files[referer],/\[\[Creek#Survey route\|the route\]\]/);
    assert.ok(after.plan({op:'validate_all'}).valid);
  });
}

test('preserves source BOM, CRLF, mode and fails closed on unrelated changes',async t => {
  const root = demo(t);
  const engine = await loadEngine();
  const path = join(root,target);
  const bytes = '\uFEFF' + readFileSync(path,'utf8').replaceAll('\n','\r\n');
  writeFileSync(path,bytes);
  chmodSync(path,0o640);
  const pending = openDirectory(engine,root,options).plan(update);
  assert.equal(pending.valid,true);
  writeFileSync(join(root,'other.md'),'concurrent');
  assert.throws(pending.apply,{code:'concurrent_modification'});
  assert.equal(readFileSync(path,'utf8'),bytes);
  const next = openDirectory(engine,root,options).plan(update);
  next.apply();
  assert.equal(statSync(path).mode & 0o777,0o640);
  const saved = readFileSync(path,'utf8');
  assert.match(saved,/^\uFEFF---\r\n/);
  assert.doesNotMatch(saved,/(?<!\r)\n/);
  assert.match(saved,/status: done/);
});

test('rollback restores earlier files if a later destination is a symlink',async t => {
  const root = demo(t);
  const engine = await loadEngine();
  const outside = join(root,'..','outside');
  mkdirSync(outside);
  symlinkSync('../outside',join(root,'zz'));
  const old = openDirectory(engine,root);
  const change = old.plan([update,{op:'create',path:'zz/x.md',body:'outside'}]);
  assert.ok(change.valid);
  assert.throws(change.apply,/Unsafe/);
  assert.equal(existsSync(join(outside,'x.md')),false);
  assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
  assert.deepEqual(openDirectory(engine,root).files,old.files);
  assert.equal(readFileSync(join(root,target),'utf8'),old.files[target]);
});

test('an invalid sequence, stale revision or broken catalog cannot be applied',async t => {
  const root = demo(t);
  const engine = await loadEngine();
  const {files,plan} = openDirectory(engine,root);
  for (const request of [
    [update,{op:'create',path:'bad.md',frontmatter:{type:'task'}}],
    {...update,if_revision:'stale'},
    {op:'create',path:'../bad.md',body:''},
    {op:'create',path:'task.md',frontmatter:{type:'task',title:'Check permits',status:'done'}},
  ]) {
    const change = plan(request);
    assert.equal(change.valid,false);
    assert.throws(change.apply,/failed plan/);
  }
  assert.deepEqual(openDirectory(engine,root).files,files);
  writeFileSync(join(root,'_types/new.md'),'cannot validate this type');
  assert.throws(openDirectory(engine,root).plan(update).apply,/failed plan/);
  assert.throws(()=>openDirectory(engine,root,{maxBytes:10}),RangeError);
  assert.throws(()=>openDirectory(engine,root,{maxFiles:2}),RangeError);
});

test('CLI uses explicit commit, accepts standard input and differentiates errors',t => {
  const root = demo(t);
  function run(args, input, code = 0) {
    const proc = spawnSync(process.execPath,['bin/mdbase-blood.mjs','-C',root,...args],{encoding:'utf8',input});
    assert.equal(proc.status,code,proc.stderr + proc.stdout);
    return proc.stdout ? JSON.parse(proc.stdout) : {};
  }
  const args = ['update',target,'-'];
  const patch = '{"status":"done"}';
  assert.deepEqual(run(args,patch).applied,[]);
  assert.equal(run(['read',target]).frontmatter.status,'open');
  assert.deepEqual(run([...args,'--native','--apply'],patch).applied,[target]);
  assert.equal(run(['read',target]).frontmatter.status,'done');
  assert.equal(run(args,'{"status":"typo"}',1).valid,false);
  run(['delete',target,'--if-revision','stale','--apply'],undefined,1);
  run(['remove','bad'],undefined,2);
  assert.equal(existsSync(join(root,target)),true);
});

test('assess and apply configuration to a real directory and reopen without changing the original .base file', async t => {
  const root = demo(t);
  const name = 'index.base';
  const content = '# Existing Obsidian view\r\nviews: []\r\n';
  writeFileSync(join(root,name),content);
  const engine = await loadEngine();
  const db = () => openDirectory(engine,root);
  const clause = {path:'/settings/record_extensions',value:'base'};
  const request = {
    op:'assess_collection_setup', application_id:'example.app',
    declaration_digest:'sha256:'+'8c'.repeat(32),
    configuration:{
      requirements:[{id:'bases',predicate:'contains',...clause}],
      provisions:[{requirement:'bases',operation:'set_add',...clause}]
    }
  };
  assert.equal(db().plan({op:'read',path:name}).valid,false);
  const assessment = db().plan(request);
  assert.deepEqual(assessment.changes,{});
  const [review] = assessment.results;
  assert.equal(review.files[0].action,'promote');
  const apply = {
    ...request, op:'apply_collection_setup',
    collection_revision:review.collection_revision, assessment_digest:review.assessment_digest
  };
  const installed = db().plan(apply);
  assert.deepEqual(installed.apply(),['mdbase.provisions.yaml','mdbase.yaml']);
  const reopened = db();
  assert.equal(reopened.plan({op:'read',path:name}).results[0].document,content);
  assert.equal(reopened.plan({op:'query'}).results[0].paths.includes(name),true);
  assert.equal(reopened.plan(apply).results[0].error.code,'concurrent_modification');
  assert.deepEqual(reopened.plan(request).results[0].operations,[]);
  assert.equal(readFileSync(join(root,name),'utf8'),content);
});

test('nested collection markers exclude subtrees and protect planned destinations',async t => {
  const root = demo(t);
  const engine = await loadEngine();
  const before = openDirectory(engine,root);
  const child = join(root,'other');
  const create = {op:'create',path:'other/new.md',body:'From parent?'};
  const pending = before.plan(create);
  assert.ok(pending.valid);
  mkdirSync(child);
  // Neither the marker nor any contents are read or interpreted.
  writeFileSync(join(child,'mdbase.yaml'),Buffer.from([255]));
  writeFileSync(join(child,'skip.md'),Buffer.from([255]));
  assert.throws(pending.apply,{code:'concurrent_modification'});
  assert.equal(existsSync(join(child,'new.md')),false);
  const next = openDirectory(engine,root);
  assert.deepEqual({...next.files},{...before.files,'other/mdbase.yaml':''});
  for (const op of [create, {op:'rename',from:target,to:'other/moved.md'}, {op:'read',path:'other/skip.md'}]) {
    assert.equal(next.plan(op).valid,false);
  }
  assert.deepEqual(next.plan(update).apply(),[target]);
  assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
  assert.equal(readFileSync(join(child,'skip.md'))[0],255);
});
