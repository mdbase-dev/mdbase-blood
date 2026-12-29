// Time complete saved-view calls through each session adapter. Outside the
// timer, reconstruct desired row positions and cell values directly in JS.
import {parseArgs} from 'node:util';
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {openNativeSession} from '../lib/node.mjs';
import {instantiate} from '../lib/wasm.mjs';
import {sessionFactory} from '../lib/session.mjs';
import {snapshot,path} from './bench-data.mjs';

const {values}=parseArgs({options:{
  size:{type:'string',default:'10000'},runs:{type:'string',default:'3'},
  dev:{type:'boolean'},binary:{type:'string'}
}});
const n=Number(values.size),runs=Number(values.runs);
assert.ok(Number.isInteger(n) && n>=100 && n<=50000 && Number.isInteger(runs) && runs>=1 && runs<=25);
const binary=values.binary ?? (values.dev?'build/dev':'build/mdbase');
const runtime=await instantiate(readFileSync(binary+'.wasm'));
const engines={native:files=>openNativeSession(files,{executable:binary}),wasm:sessionFactory(runtime)};
const base='Views/Board.base';
const files=snapshot(n,false);
for (const resource of ['mdbase.yaml','_types/base.md','_contracts/base.md']) {
  files[resource]=readFileSync('examples/bases/'+resource,'utf8');
}
files[base]='filters:\n  and:\n    - file.hasTag("task")\n    - status == "open"\n'+
  'formulas:\n  estimate: priority * 60\nviews:\n  - type: tasknotesKanban\n    name: Board\n'+
  '    order: [file.name, title, priority, due, formula.estimate]\n'+
  '    sort: [{column: due, direction: ASC}, {column: title, direction: ASC}]\n'+
  '    groupBy: {property: priority, direction: ASC}\n';
const edit=files[path(0)].replace('status: done','status: open');
const due=i=>'2027-01-'+String(i%28+1).padStart(2,'0');
const before=Array.from({length:n},(_,i)=>i).filter(i=>i%4).sort((a,b)=>a%28-b%28 || a-b);
const after=[0,...before],offset=Math.floor(n/3);
const limit=25;
function verify(result,wanted,start) {
  assert.equal(result.matched,wanted.length);
  assert.equal(result.window.total_rows,wanted.length);
  const page=wanted.slice(start,start+limit);
  assert.deepEqual(result.rows.map(r=>r.path),page.map(path));
  for(const [index,i] of page.entries()) {
    const id=String(i).padStart(6,'0'),priority=i%5+1;
    assert.deepEqual(result.rows[index].cells.map(c=>c.value),[id,'Task '+id,priority,due(i),priority*60]);
    assert.deepEqual(result.row_properties[index],{types:['task'],properties:{status:'open',priority}});
  }
  const groups=[],placements=[];
  for(let i=0;i<5;i++) {
    const all=wanted.filter(j=>j%5===i);
    const members=page.map((j,index)=>[j,index]).filter(([j])=>j%5===i);
    if(!members.length) continue;
    groups.push({key:i+1,rows:members.map(([,index])=>index)});
    placements.push({ordinal:i,total_rows:all.length,row_ordinals:members.map(([j])=>all.indexOf(j))});
  }
  assert.deepEqual(result.groups,groups);
  assert.deepEqual(result.window.groups,placements);
}
function median(t) {return Number(t.slice().sort((a,b)=>a-b)[Math.floor(t.length/2)].toFixed(2));}
for(const [backend,open] of Object.entries(engines)) {
  const times={first:[],scroll:[],edit:[]},opening=[];
  for(let i=0;i<runs;i++) {
    const t0=performance.now();
    const db=await open(files);
    opening.push(performance.now()-t0);
    try {
      for(const mode of Object.keys(times)) {
        if(mode==='edit') assert.ok((await db.sync({[path(0)]:edit})).valid);
        const start=mode==='scroll'?offset:0;
        const options={window:{offset:start,limit},now_ms:1798556400123,timezone:'UTC',property_types:{due:'date'},
          row_properties:['status','priority'],'x-blood-index':true};
        const t=performance.now();
        const result=await db.executeBase(base,options);
        times[mode].push(performance.now()-t);
        const index=mode==='scroll'?'reuse':mode==='edit' && n<16384?'refresh':'build';
        if(!values.binary) assert.equal(result['x-blood-index'],index);
        verify(result,mode==='edit'?after:before,start);
      }
    } finally {await db.close();}
  }
  console.log(JSON.stringify({backend,n,runs,matched:before.length,rows:limit,
    ...(backend==='wasm' ? {linear_mib:runtime.e.memory.buffer.byteLength / 1048576} : {}),
    open_ms:median(opening),first_ms:median(times.first),scroll_ms:median(times.scroll),after_edit_ms:median(times.edit)}));
}
