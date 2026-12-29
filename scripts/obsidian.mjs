// Independent observations captured with the pinned Connect runtime. Exact
// tag results must match in order, every bound must contain all real tags.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {loadEngine,nativeEngine} from '../lib/node.mjs';

const directory = '.reference/runtime/conformance/oracle/obsidian-1.12.7/';
const read = name => JSON.parse(readFileSync(directory+name+'.json','utf8'));
const dev = process.argv.includes('--dev');
const engine = dev ? nativeEngine('build/dev') : await loadEngine('native');
const wasm = dev ? undefined : await loadEngine('wasm');
const batch = rows => {
  const got = engine.batch(rows);
  if (wasm) assert.deepEqual(wasm.batch(rows),got);
  return got;
};

let misses = 0;
for (const name of ['common','checkbox','plain-fence','body','nested-code']) {
  const cases = read(name+'-tags.observed').cases;
  const results = batch(cases.map(x=>({op:'bases_source_tags',
    source:x.source ?? '---\ntags: '+JSON.stringify(x.raw_tags)+'\n---\n'+x.body})));
  let exact = 0;
  for (const [i,c] of cases.entries()) {
    const answer = results[i];
    if (answer.exact) exact++;
    if (!Array.isArray(answer.tags) || c.tags.some(tag=>!answer.tags.includes(tag)) ||
          (answer.exact && JSON.stringify(answer.tags)!==JSON.stringify(c.tags)) ||
          (c.qualified && !answer.exact)) {
      if (++misses < 15) console.error(name,c.id,JSON.stringify(c.source??c.body).slice(0,110),c.tags,answer);
      process.exitCode = 1;
    }
  }
  console.log(name,exact,'exact,',cases.length-exact,'bounded');
  if (name === 'nested-code') assert.ok(exact>=300);
  if (name === 'body') assert.ok(exact>=150);
}
assert.equal(misses,0);


// These fixtures carry the source records and the file tag observations
// separately. Materialise the latter in frontmatter for the directory API.
const template = Object.fromEntries(['_types/base.md','_contracts/base.md'].map(path =>
  [path,readFileSync('examples/bases/'+path,'utf8')]));
template['mdbase.yaml'] = 'spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, base]\n';
const file = name => 'Views/'+name+'.base';
function snapshot(input, patches = {}) {
  const files = {...template};
  for (const {command,source} of input.sources) files[file(command)] = source;
  for (const r of input.records) {
    const fields = Object.entries({tags:r.tags,...patches[r.path]}).map(([key,v])=> key+': '+JSON.stringify(v)).join('\n');
    files[r.path] = r.source?.startsWith('---\n') ? '---\n'+fields+'\n'+r.source.slice(4) : '---\n'+fields+'\n---\n'+(r.source??'');
  }
  return files;
}
function execute(input,files,views = input.views) {
  const ops = views.map(({command,index})=>({op:'execute_base',path:file(command),index,now_ms:input.now_ms,
    timezone:input.timezone,property_types:input.property_types}));
  const [run] = batch([{op:'collection',files,operations:ops}]);
  assert.deepEqual(run.changes,{});
  for (const r of run.results) assert.equal(r.valid,true,JSON.stringify(r.error));
  return run.results;
}
const original = read('first-slice.input');
const controller = read('first-slice.controller-observed');
const tasks = execute(original,snapshot(original));
let cells = 0;
for (const [i,view] of tasks.entries()) {
  const want = controller.controllerViews[i];
  assert.equal(view.view.name,want.name);
  const paths = view.rows.map(row=>row.path);
  if (view.groups.length) {
    // The engine breaks ties by full path, not the Obsidian controller's
    // undocumented flat order across groups. Verify every visible group.
    assert.deepEqual([...paths].sort(),[...want.rows].sort());
    assert.deepEqual(view.groups.map(g=>[g.key,g.rows.map(r=>paths[r])]),want.groups.map(g=>[g.key,g.entries]));
    if (JSON.stringify(paths)!==JSON.stringify(want.rows)) {
      assert.equal(want.name,'Kanban Board');
      assert.ok(controller.observations[i].rows.every(row=>row.sort.length===1 && row.sort[0]===null));
      assert.deepEqual(paths,[...want.rows].sort(),'directory order for tied rows');
      assert.deepEqual(paths.filter((p,i)=>p!==want.rows[i]),['Tasks/today-done.md','Tasks/today.md']);
      console.log(want.name,'two flat rows with empty sort keys differ across groups');
    }
  } else assert.deepEqual(paths,want.rows,want.name+' order');
  const observations = controller.observations[i];
  for (const row of view.rows) {
    const id = original.records.find(r=>r.path===row.path).id;
    const recorded = observations.rows.find(r=>r.id===id);
    assert.equal(row.cells.length,recorded.cells.length);
    for (const [j,cell] of row.cells.entries()) {
      const {value,selector} = recorded.cells[j];
      if (value?.error) assert.ok(cell.unavailable,selector);
      else assert.deepEqual(cell.value,value?.native_date??value,selector+' in '+row.path);
      cells++;
    }
    if (view.groups.length) {
      const group = view.groups.find(g=>g.rows.includes(view.rows.indexOf(row)));
      assert.deepEqual(group.key,recorded.group);
    }
  }
}
console.log('TaskNotes',tasks.length,'controller views,',cells,'cells including unavailable columns');


// Recreate the native link table using the original records, retaining
// case-sensitive property names. Compare stored spelling, including aliases.
const linked = read('common-links.input');
const extra = Object.fromEntries(linked.records.map(r=>[r.path,Object.fromEntries(Object.entries(r.note??{})
  .filter(([k])=>!r.source?.includes(k+':')))]));
const files = snapshot(linked,extra);
files[file('link-properties')] = 'filters: file.inFolder("Tasks")\nviews:\n  - type: table\n    order: [projects, contexts, blockedBy]\n';
const [properties] = execute(linked,files,[{command:'link-properties',index:0}]);
const samples = read('common-links.observed').cases;
assert.equal(properties.rows.length,samples.length);
for (const c of samples) {
  const found = properties.rows.find(r=>r.path===c.path);
  assert.deepEqual(found.cells,[c.native.projects.elements,c.native.contexts.elements,c.native.blockedBy.text].map(value=>({value})),c.kind);
}
console.log('Links',samples.length,'rows',samples.length*3,'property values');

// The portable subset also refuses overprecision, invalid dates normalised
// by the host, ambiguous local instants and out-of-range UTC years.
const dates = read('date-parse.observed');
const inputs = dates.cases.flatMap(c=>dates.zones.map(timezone=>({
  op:'bases_temporal',action:'inspect',date:c.source,timezone
})));
const parsed = batch(inputs);
let accepted=0,invalid=0,refused=0;
for (const [i,op] of inputs.entries()) {
  const sample = dates.cases[Math.floor(i/dates.zones.length)];
  const actual = parsed[i], expected = sample.results[op.timezone];
  if (actual.refusal) {
    assert.equal(actual.refusal,'view_unsupported_construct');
    if (expected?.ms===undefined) invalid++;
    else {
      assert.ok(['date_syntax','invalid_date','submillisecond_date','date_range','local_time_gap','local_time_ambiguous'].includes(actual.detail),op.date);
      refused++;
    }
  } else {
    assert.deepEqual(actual.value,expected,op.timezone+' '+op.date);
    accepted++;
  }
}
console.log('Dates',accepted,'exact,',invalid,'invalid inputs,',refused,'outside the portable subset');
assert.deepEqual([accepted,invalid,refused],[127,102,41]);

