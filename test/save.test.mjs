import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection, loadEngine, openDirectory, openSession} from '../lib/node.mjs';

const original = '---\ntitle: Field notes  # keep\nstatus: draft\ntags: [one]\n---\nOne\nTwo\nThree\nFour\n';
const remote = original.replace('draft','ready').replace('[one]','[one, desk]').replace('One','1');
const edit = original.replace('Field notes','Log').replace('[one]','[one, phone]').replace('Four','4');
const expected = remote.replace('Field notes','Log').replace('[one, desk]','[one, desk, phone]').replace('Four','4');
const path = 'a.md';
const base = {path,document:original};
const operation = {op:'save',path,base,document:edit};
const storedType = readFileSync('examples/tasks/_types/task.md','utf8').replace('collection:\n',
  'collection:\n  path:\n    pattern: "Tasks/{title}.md"\n    fields: [title]\n');

for (const backend of ['native','wasm']) {
  test(backend + ' saves from stale editors preserve comments, tags, disjoint lines and history guards',async t => {
    const db = await openSession({[path]:original},{backend});
    t.after(()=>db.close());
    const opened = await db.read(path);
    await db.sync({[path]:remote});
    const current = await db.read(path);
    const {version} = db;
    const precondition = await db.run({...operation,if_revision:opened.revision});
    assert.equal(precondition.results[0].error.details.reason,'revision');
    const preview = await db.plan(operation);
    assert.equal(preview.results[0].document,expected);
    assert.equal(db.version,version);
    assert.equal((await db.read(path)).document,remote);
    const saved = await db.save(path,opened,edit,{if_revision:current.revision});
    assert.equal(saved.document,expected);
    assert.notEqual(db.version,version);
    assert.equal((await db.query({where:'status == "ready"'})).paths[0],path);
    const conflict = await db.run({...operation,document:original.replace('draft','open').replace('One','First')});
    assert.equal(conflict.valid,false);
    const detail = conflict.results[0].error.details;
    assert.equal(detail.reason,'body_conflict');
    assert.equal(detail.revision,saved.revision);
    assert.deepEqual(detail.conflicts.map(c=>c.kind),['field','body']);
    assert.deepEqual(detail.conflicts[0].first,{value:'ready'});
    assert.deepEqual(detail.conflicts[0].second,{value:'open'});
    assert.deepEqual(conflict.changes,{});
    assert.deepEqual(await db.snapshot(),{[path]:expected});
  });

  test(backend + ' carries a move through a save, guards old paths and rewrites incoming links on request',async t=>{
    const db = await openSession({'b.md':remote,'link.md':'[[b]]\n'},{backend});
    t.after(()=>db.close());
    const bad = await db.run({...operation,path:'b.md',to:'c.md'});
    assert.equal(bad.results[0].error.details.conflicts[0].kind,'path');
    assert.equal((await db.run(operation)).results[0].error.code,'not_found');
    const result = await db.save('b.md',base,edit);
    assert.equal(result.path,'b.md');
    const moved = await db.save('b.md',result,expected,{to:'c.md',update_refs:true});
    assert.equal(moved.path,'c.md');
    assert.equal(moved.references_updated[0].path,'link.md');
    assert.deepEqual(await db.snapshot(),{'link.md':'[[c]]\n','c.md':expected});
  });

  test(backend + ' projects stored fields before path merge and runs lifecycle after it',async()=>{
    const p = 'Tasks/Alpha.md';
    const source = '---\ntype: task\nstatus: open\n---\nText\n';
    const files = {'_types/task.md':storedType,[p]:source};
    const db = new Collection(await loadEngine(backend),files,{now:()=> '2026-01-01T00:00:00Z'});
    const base = db.read(p);
    const rename = title=>source.replace('status:', 'title: '+title+'\nstatus:');
    const result = db.save(p,base,rename('Beta'));
    assert.equal(result.path,'Tasks/Beta.md');
    assert.equal(result.frontmatter.title,undefined);
    assert.equal(result.effective_frontmatter.title,'Beta');
    assert.ok(!result.document.includes('title:'));
    assert.match(result.document,/modified: .*2026-01-01T00:00:00/);
    const clash = db.run({op:'save',path:result.path,base,document:rename('Gamma')});
    assert.equal(clash.results[0].error.details.conflicts[0].kind,'path');
    const issue = db.run({op:'save',path:result.path,base:result,document:result.document.replace('open','bad')});
    assert.equal(issue.results[0].error.code,'invalid_record');
    assert.equal(db.read(result.path).document,result.document);
  });

  test(backend + ' malformed saves and conflicted batches cannot commit a prefix',async t=>{
    const db = await openSession({[path]:remote},{backend});
    t.after(()=>db.close());
    const unedited = await db.read(path);
    for (const invalid of [{base:null},{base:{path}},{base:{...base,revision:unedited.revision}},
      {to:'../escape.md'},{document:null},{patch:{}},{body:'new'},{document:'---\nbad: [\n---\n',base:unedited}]) {
      const attempt = await db.run({...operation,...invalid});
      assert.equal(attempt.valid,false,JSON.stringify(invalid));
      assert.deepEqual(attempt.changes,{});
    }
    const conflicted = {...operation, document:original.replace('draft','published')};
    const batch = await db.run({op:'batch',operations:[{op:'create',path:'new.md',body:'New'},conflicted]});
    assert.equal(batch.valid,false);
    assert.equal(batch.results[0].error.code,'concurrent_modification');
    const repeated = await db.run({op:'batch',operations:[{...operation,to:'b.md'},{op:'delete',path:'b.md'}]});
    assert.equal(repeated.results[0].error.code,'duplicate_batch_path');
    assert.deepEqual(await db.snapshot(),{[path]:remote});
  });
}

test('save CLI and journal honor UTF-8, dry runs, merge failures and the final snapshot',async t=>{
  const temp = mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','save-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root = join(temp,'notes');
  const old = join(temp,'base.md');
  const current = join(root,path);
  mkdirSync(root);
  const encode = s=>'\ufeff'+s.replaceAll('\n','\r\n');
  writeFileSync(current,encode(remote));
  writeFileSync(old,encode(original));
  const cli = (input,...options)=>spawnSync(process.execPath,
    ['bin/mdbase-blood.mjs','-C',root,'save',path,'-','--base',old,...options],{input,encoding:'utf8'});
  const checked = cli(encode(edit));
  assert.equal(checked.status,0,checked.stderr);
  assert.equal(JSON.parse(checked.stdout).changes[path],encode(expected));
  assert.equal(readFileSync(current,'utf8'),encode(remote));
  const failed = cli(encode(original.replace('One','First')),'--apply');
  assert.equal(failed.status,1,failed.stderr);
  assert.equal(JSON.parse(failed.stdout).error.details.reason,'body_conflict');
  assert.equal(cli(Buffer.of(0xff),'--apply').status,2);
  assert.equal(readFileSync(current,'utf8'),encode(remote));
  const plan = openDirectory(await loadEngine(),root).plan({...operation,base:{path,document:encode(original)},document:encode(edit)});
  assert.equal(plan.valid,true);
  const saved = cli(encode(edit),'--apply','--native');
  assert.equal(saved.status,0,saved.stderr);
  assert.throws(plan.apply);
  assert.equal(readFileSync(current,'utf8'),encode(expected));
});
