// Compare the directory API and Connect's captured-order view evaluator.
// No controller output or expected rows are used to seed the sort order.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine,parse,stringify} from '../lib/node.mjs';

const path = '.reference/runtime/conformance/determinism/bases-view.log';
const cases = readFileSync(path,'utf8').trim().split('\n').filter(line=>line[0]==='{').map(parse).slice(0,5);
assert.equal(cases.length,5);
const file=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(file);
const wasm=await wasmEngine(readFileSync(file+'.wasm'));
const config='spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, base]\n';
let seed=0x1ce44;
function random(n) {
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return Math.floor(seed/2**32*n);
}
function shuffled(records) {
  const rows=records.slice();
  for(let i=rows.length-1;i>0;i--) {
    const j=random(i+1);
    [rows[i],rows[j]]=[rows[j],rows[i]];
  }
  return rows;
}
function oracle(inputs) {
  const result=spawnSync('build/mdbase-oracle',[],{
    input:inputs.map(x=>stringify(x)).join('\n')+'\n',maxBuffer:48<<20
  });
  if(result.error) throw result.error;
  assert.equal(result.status,0,result.stderr.toString());
  const log=parse(result.stdout.toString('utf8'));
  assert.equal(log.rejected,0);
  return log.results;
}
function render(record) {
  const files={'mdbase.yaml':config,[record.path]:record.source};
  for(const resource of record.resources) files[resource.path]=resource.source;
  // Vary the actual storage order separately. It must not decide a tie.
  for(const r of shuffled(record.records)) files[r.path]=r.source;
  const inventory_order=record.records.map(r=>r.path);
  inventory_order.splice(random(inventory_order.length+1),0,record.path);
  const action={op:'execute_base',candidate_scan:process.argv.includes('--candidates'),path:record.path,index:record.index,property_types:record.property_types,
    now_ms:1781075828070,timezone:'UTC',inventory_order};
  const n=record.records.length;
  const windows=[{offset:0,limit:1},{offset:1,limit:3},{offset:random(n),limit:1+random(7)},
    {offset:random(2)?0xffffffff:n+1,limit:0x10000}];
  return {op:'collection',files,operations:[action,...windows.map(window=>({
    ...action,window,row_properties:['status','priority','absent']
  }))]};
}
let views=0,cells=0,rows=0,pages=0,pageRows=0,placed=0;

// Derive the expected page solely from the full ordered Rust capture.
// A page is a slice of the global order, not a slice of each group.
function checkPage(where,page,request,want,records) {
  assert.equal(page.valid,true,where+' '+JSON.stringify(page.error));
  const {offset,limit}=request;
  const slice=want.rows.slice(offset,offset+limit);
  assert.deepEqual(page.rows.map(({path,cells})=>({path,cells})),slice.map(r=>({
    path:records.get(r.id).path,cells:r.cells
  })),where+' visible cells');
  assert.deepEqual(page.row_properties,slice.map(r=>{
    const {status,priority}=records.get(r.id).note;
    return {types:[],properties:{status,priority}};
  }),where+' effective properties');
  const groups=[],placements=[];
  for(const [ordinal,{key,rows}] of want.groups.entries()) {
    const group=rows.map((index,i)=>[index-offset,i]).filter(([local])=>local>=0 && local<slice.length);
    if(!group.length) continue;
    groups.push({key,rows:group.map(([local])=>local)});
    placements.push({ordinal,total_rows:rows.length,row_ordinals:group.map(([,i])=>i)});
    placed+=group.length;
  }
  assert.deepEqual(page.groups,groups,where+' visible groups');
  assert.deepEqual(page.window,{request,total_rows:want.rows.length,groups:placements},where+' global placement');
  pages++;
  pageRows+=slice.length;
}
function check(inputs) {
  const expected=oracle(inputs);
  const tasks=inputs.map(render);
  const actual=native.batch(tasks);
  assert.deepEqual(wasm.batch(tasks),actual,'native and WASM');
  for(const [i,view] of inputs.entries()) {
    const desired=expected[i];
    const where='view '+views+' ('+view.index+')';
    assert.ok(desired.value,where+' Rust '+JSON.stringify(desired).slice(0,100));
    const want=desired.value;
    const paths=new Map(view.records.map(r=>[r.id,r.path]));
    const got=actual[i].results[0];
    assert.equal(got.valid,true,where+' '+JSON.stringify(got.error));
    assert.equal(got.matched,want.rows.length,where+' membership');
    assert.deepEqual(got.rows.map(row=>row.path),want.rows.map(r=>paths.get(r.id)),where+' tie order');
    assert.deepEqual(got.groups,want.groups,where+' groups');
    for(const [j,row] of got.rows.entries()) {
      assert.deepEqual(row.cells,want.rows[j].cells,where+' '+row.path+' cells');
      cells+=row.cells.length;
    }
    const records=new Map(view.records.map(r=>[r.id,r]));
    for(let j=1;j<tasks[i].operations.length;j++) {
      checkPage(where+' page '+j,actual[i].results[j],tasks[i].operations[j].window,want,records);
    }
    views++;
    rows+=want.rows.length;
  }
}

for(let i=0;i<16;i++) {
  check(cases.flatMap(view=>Array.from({length:4},()=>({...view,records:shuffled(view.records)}))));
}
console.log('Captured inventory, both engines vs Rust',views,'TaskNotes views,',rows,'rows,',cells,'cells');
console.log('Pages derived from Rust order',pages,'pages,',pageRows,'rows,',placed,'group placements');
