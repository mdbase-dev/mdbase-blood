import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {Collection,loadEngine,openDirectory} from '../lib/node.mjs';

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
