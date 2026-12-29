import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openDirectory,wasmEngine} from '../lib/node.mjs';
import {createWorkspace} from '../examples/browser/workspace.mjs';

const module = await WebAssembly.compile(readFileSync('build/mdbase.wasm'));
const engine = await wasmEngine(module);
const examples = Object.fromEntries(['tasks','bases'].map(k=>[k,openDirectory(engine,'examples/'+k).files]));

test('offline demo keeps source bytes, versions, history and links consistent',async t=>{
  const run = await createWorkspace(module,examples);
  t.after(()=>run('close'));
  const {catalog,version}=await run('open',{sample:'survey'});
  assert.equal(catalog.records,13);
  assert.equal((await run('query',{where:'status == "open"'})).meta.total_count,10);
  assert.deepEqual(await run('bases'),[]);
  const before = await run('export');
  const from = 'Tasks/Print maps.md', to = 'Tasks/Survey maps.md';
  const result = await run('read',{path:from});
  assert.equal(result.document,before[from]);
  const preview = await run('preview',{version,operation:{op:'rename',from,to,update_refs:true}});
  assert.equal(preview.changes[from],null);
  assert.match(preview.changes['Tasks/Check permits.md'],/Survey maps#Survey route\|the route/);
  assert.deepEqual(await run('export'),before);
  const updated = await run('apply',{version});
  const renamed = await run('export');
  assert.ok(updated.undo);
  assert.equal(renamed[to],preview.changes[to]);
  await assert.rejects(run('apply',{version}),/Preview/);
  const undo = await run('undo',{version:updated.version});
  assert.deepEqual(await run('export'),before);
  const redo = await run('redo',{version:undo.version});
  assert.deepEqual(await run('export'),renamed);
  const state = await run('undo',{version:redo.version});
  const operation = {op:'save',path:from,base:result,if_revision:result.revision,update_refs:true,
    document:result.document.replace('open','done')};
  await assert.rejects(run('save',{version:state.version,operation:{...operation,document:operation.document.replace('priority: 1','priority: 9')}}));
  assert.deepEqual(await run('export'),before);
  const saved = await run('save',{version:state.version,operation});
  assert.equal(saved.redo,false);
  assert.equal((await run('query',{where:'status == "open"'})).meta.total_count,9);
  const next = await run('export');
  await assert.rejects(run('open',{files:{'../bad.md':'oops'}}));
  assert.deepEqual(await run('export'),next);
  const fresh = await run('open',{files:JSON.parse(JSON.stringify(next))});
  assert.equal(fresh.undo,false);
  assert.deepEqual(await run('export'),next);
});

test('browser examples use the real saved views and a 10,000-note task collection',async t=>{
  const run = await createWorkspace(module,examples);
  t.after(()=>run('close'));
  await run('open',{sample:'bases'});
  assert.equal((await run('bases')).length,2);
  const {rows} = await run('base',{path:'Views/Projects.base',index:0});
  assert.equal(rows[0].cells[0].value,'Confirm venue');
  const state = await run('open',{sample:'large'});
  assert.equal(state.catalog.records,10000);
  const result=await run('query',{where:'status == "open"',select:['title'],limit:50});
  assert.equal(result.meta.total_count,7500);
  assert.equal(result.paths.length,50);
});
