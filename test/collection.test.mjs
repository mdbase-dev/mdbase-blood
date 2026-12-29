import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Collection, loadEngine, parse, stringify } from '../lib/node.mjs';

const options = { now:()=>'2026-02-01T00:00:00.111Z', seed:()=>'ab'.repeat(32) };

test('lossless integers and a repeated WASM instance', async () => {
  const engine = await loadEngine();
  for (const n of [9223372036854775807n, -9223372036854775808n]) {
    const input = {op:'write',path:'counter.md',source:'',set:{counter:n}};
    const {document} = engine(input);
    assert.match(document, new RegExp(String(n)));
    const db = new Collection(engine,{'counter.md':document});
    assert.equal(db.read('counter.md').frontmatter.counter, n);
    assert.equal(parse(stringify([n]))[0],n);
  }
  assert.throws(() => stringify(2 ** 61),RangeError);
  assert.throws(() => stringify(Infinity),RangeError);
  assert.throws(() => stringify(2n ** 64n),RangeError);
  assert.throws(() => engine({op:'__invalid__'}), /rejected/);
  assert.deepEqual(engine.batch([]),[]);
  assert.equal(engine({op:'check_path',path:'🐋.md'}),'ok');
});

for (const backend of ['native','wasm']) {
  test(backend + ' read-your-writes, dry runs, conflict rollback and lifecycle',async () => {
    const source = '---\nkind: mdbase.type\nname: item\nversion: 1\nmatch:\n  where: {type: item}\n' +
       'schema: {dialect: json-schema-2020-12, value: {type: object}}\nlifecycle:\n  on_create:\n    set:\n      id: {uuid: true}\n      created: {now: true}\n---\n';
    const db = new Collection(await loadEngine(backend),{'_types/item.md':source},options);
    const request = {op:'create',path:'x.md',frontmatter:{type:'item',title:'One'}};
    const preview = db.plan([request, {op:'read',path:'x.md'}]);
    assert.equal(preview.valid,true,JSON.stringify(preview));
    assert.equal(preview.results[1].frontmatter.created,options.now());
    assert.match(preview.results[0].frontmatter.id,/^[a-f0-9-]{36}$/);
    assert.throws(()=>db.read('x.md'),/not_found/);
    const created = db.create(request.path,request.frontmatter);
    assert.equal(preview.changes['x.md'],created.document);
    const original = db.snapshot();
    const changes = db.run([
      {op:'update',path:'x.md',patch:{title:'Something'}},
      {op:'delete',path:'other.md'}
    ]);
    assert.equal(changes.valid,false);
    assert.deepEqual(db.snapshot(),original);
    const updated = db.update('x.md',{title:'Two'},{if_revision:created.revision});
    assert.notEqual(updated.revision,created.revision);
    assert.throws(()=>db.update('x.md',{title:'Three'},{if_revision:created.revision}),/concurrent_modification/);
    db.rename('x.md','y.md');
    assert.deepEqual(db.query({where:'title == "Two"'}).paths,['y.md']);
    db.delete('y.md');
    assert.deepEqual(db.query().paths,[]);
  });
}

test('public API with no Node builtins only needs the supplied WASM bytes', async () => {
  const { wasmEngine, Collection } = await import('mdbase-blood');
  const { readFileSync } = await import('node:fs');
  const db = new Collection(await wasmEngine(readFileSync(new URL(import.meta.resolve('mdbase-blood/mdbase.wasm')))));
  db.create('🐝.md', { title:'Møre' });
  assert.equal(db.read('🐝.md').frontmatter.title,'Møre');
});
