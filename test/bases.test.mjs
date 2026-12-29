import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {Collection,nativeEngine,wasmEngine,openDirectory} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const loadEngine=backend=>backend==='native'?nativeEngine(binary):wasm;
const dir = 'examples/bases';
const now = ()=>'2026-12-29T15:00:00.123Z';
const projects = 'Views/Projects.base', estimates = 'Views/Estimates.base';
const hints = {due:'date', scheduled:'date'};

for (const backend of ['native','wasm']) {
  test(backend+' executes the original TaskNotes Projects view through the catalog',async () => {
    const engine = await loadEngine(backend);
    const db = new Collection(engine,openDirectory(engine,dir).files,{now});
    const catalog = db.listBases();
    assert.deepEqual(catalog.bases.map(b=>b.path),[estimates,projects]);
    assert.deepEqual(catalog.diagnostics,[]);
    const source = catalog.bases[1];
    assert.equal(source.views[0].type,'tasknotesTaskList');
    const result = db.executeBase(source.path,{if_revision:source.revision,property_types:hints});
    assert.equal(result.timezone,'Australia/Melbourne');
    assert.equal(result.now_ms,Date.parse(now()));
    assert.deepEqual(result.columns.map(x=>x.key),['title','scheduled','due']);
    assert.deepEqual(result.rows.map(row=>row.path),['Tasks/venue.md','Tasks/speaker.md','Tasks/travel.md']);
    assert.deepEqual(result.groups,[
      {key:['[[Fieldwork]]'],rows:[2]},
      {key:['[[Workshop|Planning]]'],rows:[0,1]}
    ]);
    const first = result.rows[0];
    db.update(first.path,{status:'done'},{if_revision:first.revision});
    assert.equal(db.executeBase(source.path).matched,2);
    assert.throws(()=>db.update(first.path,{status:'open'},{if_revision:first.revision}),/concurrent_modification/);
    assert.throws(()=>db.executeBase(source.path,{if_revision:'stale'}),/concurrent_modification/);
    assert.throws(()=>db.executeBase(source.path,{index:-1}),/base_view_not_found/);
    assert.throws(()=>db.executeBase(source.path,{max_allocation:1}),/query_budget_exceeded/);
    assert.throws(()=>db.executeBase(source.path,{cancelled:true}),/query_cancelled/);
    assert.throws(()=>db.executeBase(source.path,{now_ms:-9223372036854775808n}),/date_range/);
  });

  test(backend+' separates unavailable cells from errors and evaluates summaries before limits',async()=>{
    const engine = await loadEngine(backend);
    const db = new Collection(engine,openDirectory(engine,dir).files,{now});
    const result = db.executeBase(estimates,{property_types:hints});
    assert.equal(result.matched,3);
    assert.equal(result.rows.length,2);
    assert.deepEqual(result.rows.map(r=>r.cells[3].value),[30,120]);
    assert.deepEqual(result.rows[0].cells[4],{unavailable:'file_time_not_captured'});
    assert.deepEqual(result.summaries,{hours:4,due:'2027-01-28'});
    const cards = db.executeBase(estimates,{index:1});
    assert.equal(cards.rows.length,3);
    assert.deepEqual(cards.rows[0].cells[2].value,['#task']);
    const files = db.snapshot();
    files[estimates] = files[estimates].replace('property: due','property: file.ctime');
    const noTimes = new Collection(engine,files,{now});
    assert.throws(()=>noTimes.executeBase(estimates),/file_time_not_captured/);
    const observations = Object.fromEntries(Object.keys(files).map(key=>[key,{created_ms:1000,created_origin:'create_log'}]));
    const timed = noTimes.executeBase(estimates,{observations,property_types:hints});
    assert.match(timed.rows[0].cells[4].value,/^1970-01-01T/);
    const refused = db.run([{op:'delete',path:'Tasks/speaker.md'},{op:'execute_base',path:projects}]);
    assert.equal(refused.valid,false);
    assert.equal(refused.results[1].error.detail,'property_types_not_captured');
    assert.equal(db.executeBase(projects).matched,3);
  });
}

test('CLI discovers bases and handles a fixed host clock',()=>{
  const run = (...args)=>JSON.parse(execFileSync(process.execPath,['bin/mdbase-blood.mjs','-C',dir,...args],{encoding:'utf8'}));
  const base = run('bases').bases[0];
  const view = run('base',base.path,'0','--clock',now(),'--if-revision',base.revision,
    '--timezone','UTC','--property-types',JSON.stringify(hints));
  assert.equal(view.matched,3);
  assert.equal(view.now_ms,Date.parse(now()));
  assert.equal(view.timezone,'UTC');
});

for (const backend of ['native','wasm']) {
  test(backend+' preserves the captured inventory order only at equal sort keys',async()=>{
    const engine = await loadEngine(backend);
    const files = {...openDirectory(engine,dir).files};
    files[projects]='filters: file.inFolder("Tasks")\nviews:\n  - type: table\n    order: [file.path]\n    sort:\n      - property: rank\n        direction: DESC\n';
    const paths=Object.keys(files).filter(p=>p.startsWith('Tasks/')).sort();
    for (const [i,path] of paths.entries()) files[path]='---\nrank: '+(i%2)+'\n---\n';
    const db = new Collection(engine,files,{now});
    const order=options=>db.executeBase(projects,options).rows.map(row=>row.path);
    const ties=paths.filter((_,i)=>i%2);
    const rest=paths.filter((_,i)=>!(i%2));
    assert.deepEqual(order(),[...ties,...rest]);
    const inventory_order=db.query({select:['file.path']}).results.map(r=>r.path).sort().reverse();
    assert.deepEqual(order({inventory_order}),[...ties.slice().reverse(),...rest.slice().reverse()]);
    assert.deepEqual(order(),[...ties,...rest]);
    for(const bad of [null,{},inventory_order.slice(1),[...inventory_order,'stale.md'],
      ...[inventory_order[1],'missing.md','mdbase.yaml',0,null].map(v=>[v,...inventory_order.slice(1)])]) {
      assert.throws(()=>order({inventory_order:bad}),/view_tie_order_not_captured/);
    }
    db.delete(paths[0]);
    assert.throws(()=>order({inventory_order}),/view_tie_order_not_captured/);
  });
}
