// Evolving inventories exercise independent field caches, positional moves,
// rollback, duplicate type names, lookup bounds and diagnostic ordering.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {openNativeSession,wasmEngine,wasmSessions,stringify} from '../lib/node.mjs';
import {instant,seed,comparable,rustBatch} from './rust-collection.mjs';
import {snapshot,path} from './bench-data.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(binary+'.wasm'));
const guest=await wasmSessions(module),cold=await wasmEngine(module);
const opts={now:()=>instant,seed:()=>seed},key='x-blood-candidates';
const size=46,files=snapshot(0,false),type=files['_types/task.md'];
files['_types/memo.md']='---\nkind: mdbase.type\nname: Memo\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
const wide='ß'.repeat(130);
let rnd=457;
const random=n=>{rnd=(Math.imul(rnd,1664525)+1013904223)>>>0;return Math.floor(rnd*n/4294967296);};
const body=(n,iteration)=>{
  const r=(n+iteration)%17;
  const data={
    type:['task','Memo',['task','Memo'],'task','task','task','task',undefined][r%8],
    status:r%4?'open':'done',title:'Task '+n,priority:r%5+1,
    code:'code-'+r,owner:'owner-'+(r%13),active:r%3!==0,
    category:[true,'1',1,null,[1],{},'false',false,'',wide,undefined,'é','ß','ΩΣ','ΟΣ','done','open'][r],
    due:'2027-01-'+String(1+r).padStart(2,'0'),
    created:'2026-10-15T00:00:00Z',rank:r%7,
    tags:r===4?null:['task','area/'+(r%11),'area/'+(r%11)],
    extra:r%2?'alpha':'beta'
  };
  return '---\n'+JSON.stringify(data)+'\n---\ntext '+n+' v'+iteration+' [[Tasks/000006]]';
};
for(let i=0;i<size;i++)files[path(i)]=body(i,0);
const native=await openNativeSession(files,{...opts,executable:binary}),wasm=await guest(files,opts);
const where=(expr,more)=>({op:'query',clock:instant,where:expr,limit:8,select:['file.path','title'],...more});
const batches=[],diffs=[],modes={};
let queries=0,indexed=0,examined=0,rows=0,moves=0,changes=0,warnings=0,rejections=0;
// Core's fixture harness iterates UUIDs derived from path hashes. The
// two Blood executions must agree verbatim including warning order. Across
// stores compare each path's ordered diagnostics without reordering rows.
function compare(input){
  const value=comparable(input,'query');
  if(value.diagnostics)value.diagnostics.sort((a,b)=>(a.path??'')<(b.path??'')?-1:(a.path??'')>(b.path??'')?1:0);
  return value;
}
function verify(){
  const rust=rustBatch(batches.map(d=>d.req));
  for(const [i,batch] of batches.entries()){
    for(const [j,op] of batch.req.operations.entries()){
      const want=compare(rust[i].results[j]), got=compare(batch.results[j]);
      if(!isDeepStrictEqual(want,got))diffs.push({step:batch.step,op,want,got});
    }
  }
  batches.length=0;
}
try{
  for(let step=0;step<96;step++){
    const delta={};
    for(let j=0;j<=step%3;j++){
      const i=random(size+8);
      delta[path(i)]=body(i,step+1);
    }
    if(step%3===0){
      const src=Object.keys(files).filter(x=>x.startsWith('Tasks/')).sort()[random(20)];
      const dest=path(size+8+step);
      delta[src]=null;delta[dest]=files[src];moves++;
    }
    if(step%24===8)delta['_types/task.md']=type.replace('priority: 3','priority: 3, code: "code-0"');
    if(step%24===16)delta['_types/task.md']=type;
    if(step%13===0){
      const invalid={'mdbase.yaml':'spec_version: "unsupported"'};
      const outcome=await native.sync(invalid);
      assert.deepEqual(outcome,await wasm.sync(invalid));
      assert.equal(outcome.valid,false);
      rejections++;
    }
    const applied=await native.sync(delta);
    assert.deepEqual(applied,await wasm.sync(delta));
    assert.equal(applied.valid,true);
    for(const [p,data] of Object.entries(delta)){
      if(data===null)delete files[p];
      else files[p]=data;
      changes++;
    }
    const n=step%17,m=(step+1)%17;
    const category=[true,'1',false,'',wide,'ß','ΩΣ','ΟΣ'][step%8];
    const term='code == "code-'+n+'"',alt='code == "code-'+m+'"';
    const tests=[
      where(term),where(alt),where('('+term+' || '+alt+') && priority >= 2',{order_by:[{field:'priority',direction:'desc'}]}),
      where('!('+term.replace('==','!=')+')'),
      where(term+' && active == false',{order_by:[{field:'file.path',direction:'desc'}]}),
      where('file.path == "'+path(step%60)+'" || file.path == "'+path(9)+'"'),
      where('file.path == "'+path(step%60)+'" && file.body.contains("text")'),
      where('owner == "owner-'+step%13+'"',{group_by:[{field:'status'}],summaries:[{function:'sum',field:'priority'}]}),
      where('title >= "Task '+n+'" && title < "Task '+m+'"',{group_by:[{field:'status'}],summaries:[{function:'sum',field:'priority'}]}),
      where('"Task '+n+'" < title && "Task '+m+'" >= title'),
      where('title < "Task '+n+'"',{types:['memo']}),
      where('title > "Task '+n+'"',{select:[{name:'ok',expr:'1 / priority'}]}),
      where('category >= "M" && category < "δ"'),
      where('tags.exists(t,t == "area/'+n%11+'")',{order_by:[{field:'title'}]}),
      where('"area/'+m%11+'" in tags'),
      where('file.body.contains("text '+n+' ")',{include_body:true}),
      where('file.body.lower().contains("tasks/'+String(n).padStart(6,'0')+'")'),
      where('extra.lower().contains("ph")'),
      where('category == '+JSON.stringify(category)),
      where('category == true || category == "1" || category == true'),
      where('category == false || category == ""'),
      where('title == "Task '+step%size+'"',{select:[{name:'ok',expr:'file.hasLink("[[Tasks/000006]]")'}]}),
      where('status == "done"',{types:['MEMO','memo']}),
      where('active == true',{types:['MEMO','TASK']}),
      where('extra == "alpha" && today() == today()'),
      where('rank < 2',{types:['memo']}), where('priority > 1',{types:['memo','MEMO']}),
      where('false'),where('false || '+term),
      where('created == "2026-10-15T00:00:00Z"'),where('raw.code == "x"'),
      where('code == "code-1" && 1 / 0 == 1'),where('status == "open" || '+alt),
      where('active == false',{projections:{fault:'1 / 0'}}),
      where('this.file.path == file.path',{context:{this:{path:Object.keys(files).find(p=>p.startsWith('Tasks/')).toUpperCase()}}}),
      where(term,{context:{this:{path:'no-record.md'}}})
    ];
    const req={op:'collection',files:{...files},operations:tests};
    const expected=cold(req).results;
    const ops=tests.map(q=>({...q,[key]:true}));
    const actual=await native.plan(ops),other=await wasm.plan(ops);
    assert.deepEqual(actual,other);
    assert.equal(actual.valid,false);
    assert.equal(actual.results.length,tests.length);
    for(const [i,result] of actual.results.entries()){
      if(!result.valid){
        assert.equal(result.error.code,'context_not_found');
        assert.deepEqual(result,expected[i]);
        queries++;
        continue;
      }
      const measure=result.meta[key];
      delete result.meta[key];
      modes[measure.mode]=(modes[measure.mode]??0)+1;
      if(measure.indexed)indexed++;
      examined+=measure.evaluated;
      rows+=actual.catalog.records;
      warnings+=result.diagnostics.length;
      assert.deepEqual(result,expected[i],'cached vs cold at '+step+' '+stringify(tests[i]));
      queries++;
    }
    batches.push({step,req,results:expected});
    if(batches.length===8)verify();
  }
  if(batches.length)verify();
}finally{await native.close();await wasm.close();}
console.log('Blood lookups vs cold and Rust',JSON.stringify({queries,modes,indexed,rows,examined,warnings,changes,moves,rejections,differences:diffs.length}));
if(diffs.length){
  writeFileSync('build/lookup-diffs.json',stringify(diffs.slice(0,200),2)+'\n');
  process.exitCode=1;
}
assert.ok(modes.build>0 && modes.reuse>0 && modes.path>0 && indexed>500 && examined<rows);
