// Compare changing session results to a fresh collection and the pinned
// Connect view evaluator. Derive expected placements from its full order.
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {openNativeSession,wasmSessions,wasmEngine} from '../lib/node.mjs';

const file=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(file+'.wasm'));
const cold=await wasmEngine(module);
const open=await wasmSessions(module);
const sourceName='Views/Board.base';
const config='spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, base]\n';
const resources=['_types/base.md','_contracts/base.md'].map(path=>({
  path,source:readFileSync('examples/bases/'+path,'utf8')
}));
const name=i=>'Tasks/'+String(i).padStart(3,'0')+'.md';
const stat='x-blood-index';
let seed=0x7afa0;
function random(n) {
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return Math.floor(seed/2**32*n);
}
function shuffle(items) {
  for(let i=items.length-1;i>0;i--) {
    const j=random(i+1);
    [items[i],items[j]]=[items[j],items[i]];
  }
  return items;
}
function record(i,version) {
  const tags=random(4)?['task']:['archived','task'];
  const status=random(6)?'open':'done';
  const rank=random(4)+1,project=['One','北','🌼','Beta',null][random(5)];
  const due='2026-06-'+String(8+random(8)).padStart(2,'0');
  const title='Note '+i+' version '+version;
  const note={status,rank,project,due,title,tags,minutes:random(27)*5};
  const source='---\n'+Object.entries(note).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n';
  return {id:String(i),path:name(i),source,note,captured_tags:tags.map(t=>'#'+t)};
}
function board(lane) {
  const column=lane%2?'project':'rank';
  const direction=lane%3?'ASC':'DESC';
  return 'filters:\n  and:\n    - file.hasTag("task")\n    - \'!file.hasTag("archived")\'\n    - status == "open"\n'+
    'formulas:\n  points: minutes * 2\nviews:\n  - type: table\n    order: [title, file.name, due, project, formula.points, file.tags]\n'+
    '    sort: [{column: due, direction: '+direction+'}, {column: rank, direction: DESC}]\n'+
    '    groupBy: {property: '+column+', direction: '+direction+'}\n';
}
const property_types={due:'date'};
const sample=process.argv.includes('--sample');
const candidates=process.argv.includes('--candidates');
const changingFiles=process.argv.includes('--files');
const count=sample?8:48;
const totals={versions:0,pages:0,changed:0,visible:0,placements:0,build:0,reuse:0,refresh:0};
function reference(inputs) {
  const child=spawnSync('build/mdbase-oracle',[],{encoding:'utf8',maxBuffer:32<<20,
    input:inputs.map(row=>JSON.stringify(row)).join('\n')+'\n'});
  if(child.error) throw child.error;
  assert.equal(child.status,0,child.stderr);
  const result=JSON.parse(child.stdout);
  assert.equal(result.rejected,0);
  return result.results;
}
function verify(page,full,request,byId) {
  assert.ok(full.value,JSON.stringify(full).slice(0,120));
  const {rows,groups}=full.value;
  const {limit,offset}=request;
  assert.equal(page.matched,rows.length);
  const expected=rows.slice(offset,offset+limit);
  assert.deepEqual(page.rows.map(({path,cells})=>({path,cells})),expected.map(r=>({path:byId.get(r.id).path,cells:r.cells})));
  assert.deepEqual(page.row_properties,expected.map(r=>{
    const {project,title,rank}=byId.get(r.id).note;
    return {types:[],properties:{title,rank,project}};
  }));
  const visible=[],metadata=[];
  for(const [ordinal,g] of groups.entries()) {
    const ordinals=[];
    g.rows.forEach((index,i)=>{if(index>=offset && index<offset+limit) ordinals.push(i);});
    if(!ordinals.length) continue;
    visible.push({key:g.key,rows:ordinals.map(i=>g.rows[i]-offset)});
    metadata.push({ordinal,total_rows:g.rows.length,row_ordinals:ordinals});
    totals.placements+=ordinals.length;
  }
  assert.deepEqual(page.groups,visible);
  assert.deepEqual(page.window,{request,total_rows:rows.length,groups:metadata});
  totals.visible+=expected.length;
}

for(let lane=0;lane<(sample?2:8);lane++) {
  const source=board(lane);
  const records=Array.from({length:47},(_,i)=>record(i,0));
  const captured=!changingFiles && lane%2;
  const order=captured?shuffle(records.map((_,i)=>i)):records.map((_,i)=>i);
  const inventory=order.map(name);
  inventory.splice(random(inventory.length+1),0,sourceName);
  const files={'mdbase.yaml':config,[sourceName]:source,...Object.fromEntries(resources.map(r=>[r.path,r.source]))};
  const snapshots=[];
  for(let v=0;v<count;v++) {
    const delta={};
    let ids=v?Array.from({length:1+random(4)},()=>random(records.length)):shuffle(records.map((_,i)=>i));
    if(v && changingFiles) {
      const add=v%4===1?0:v%4===2?3:1+random(4);
      const remove=v%4===2?0:v%4===1?3:add;
      for(let k=0;k<remove;k++) {
        const [old]=order.splice(random(order.length),1);
        delta[name(old)]=null;
      }
      ids=v%4===1?[]:ids.map(k=>order[k%order.length]);
      const unused=shuffle(Array.from({length:128},(_,i)=>i).filter(i=>!order.includes(i)&&!(name(i) in delta)));
      for(const i of unused.slice(0,add)){order.push(i);ids.push(i);}
      order.sort((a,b)=>a-b);
    }
    for(const i of ids) {
      if(v) records[i]=record(i,v);
      delta[name(i)]=records[i].source;
    }
    if(v) totals.changed+=Object.keys(delta).length;
    for(const [key,text] of Object.entries(delta)) {
      if(text===null)delete files[key];else files[key]=text;
    }
    const ops=[{offset:random(20),limit:1+random(12)},{offset:random(46),limit:1+random(5)}].map(window=>({
      op:'execute_base',path:sourceName,window,property_types,index:0,now_ms:1781075828070,timezone:'UTC',
      clock:'2026-06-10T00:00:00Z',row_properties:['title','rank','project'],...(captured?{inventory_order:inventory}:{})
    }));
    const referenceInput={op:'bases_view',source,path:sourceName,index:0,property_types,
      resources,records:order.map(i=>records[i])};
    snapshots.push({files:{...files},ops,delta,referenceInput});
  }
  const native=await openNativeSession(snapshots[0].files,{executable:file});
  const wasm=await open(snapshots[0].files);
  try {
    const full=reference(snapshots.map(s=>s.referenceInput));
    for(const [i,s] of snapshots.entries()) {
      const expected=cold({op:'collection',files:s.files,operations:s.ops});
      assert.deepEqual(expected.changes,{});
      assert.equal(expected.results.length,s.ops.length);
      const byId=new Map(s.referenceInput.records.map(r=>[r.id,r]));
      for(const [pageIndex,page] of expected.results.entries()) {
        assert.equal(page.valid,true,JSON.stringify(page.error));
        verify(page,full[i],s.ops[pageIndex].window,byId);
        totals.pages++;
      }
      for(const db of [native,wasm]) {
        if(i && changingFiles && i%2) {
          // Queue several snapshots without an intervening read.
          for(const [key,text] of Object.entries(s.delta))assert.ok((await db.sync({[key]:text})).valid);
        } else if(i) assert.equal((await db.sync(s.delta)).valid,true);
        const response=await db.run(s.ops.map(op=>({...op,candidate_scan:candidates,[stat]:true})));
        assert.equal(response.valid,true,JSON.stringify(response.results[0].error));
        for(const [j,page] of response.results.entries()) {
          const mode=j?'reuse':i?'refresh':'build';
          assert.equal(page[stat],mode,'lane '+lane+', version '+i);
          if(db===native) totals[mode]++;
          delete page[stat];
          assert.deepEqual(page,expected.results[j],'lane '+lane+', version '+i+', page '+j);
        }
      }
      totals.versions++;
    }
  } finally {await native.close();await wasm.close();}
}
assert.equal(totals.placements,totals.visible);
console.log('Saved views in both sessions vs fresh reads and Rust',candidates?'candidate scan':'full scan',changingFiles?'changing inventory':'fixed inventory',JSON.stringify(totals));
