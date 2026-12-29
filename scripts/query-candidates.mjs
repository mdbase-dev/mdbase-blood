// Compare the actual compiler output on both backends to the Rust compiler,
// then check the provider separately against full evaluation on every input.
import {strict as assert} from 'node:assert';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch,instant} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const type=readFileSync('examples/tasks/_types/task.md','utf8');
const typed=type.replace('read_defaults: {priority: 3}', 'read_defaults: {priority: 3, status: open}')
  .replace('modified: {type: string, format: date-time}', 'nested: {type: object, properties: {when: {type: string, format: date-time}}}');
import {queries as cases} from "./query-cases.mjs";
const fixtures=[
  ['Work/A.md',{type:'task',title:'ΟΣ',status:'open',active:true,priority:1,due:'2024-11-30',tags:['work','foo']},'Hello world [[Target]] #help'],
  ['Work/Next/B.md',{type:'task',title:'λίθος ΟΣ',status:'done',active:false,priority:5,due:'2023-03-03',created:'2024-11-30T00:00:00Z'},'![[Image.png]] [[../../Target]]'],
  ['Target.md',{type:'task',title:'Target',status:'done',active:true,due:'2028-08-01',nested:{when:'2024-11-30T00:00:00Z',title:'ok'}},'Σ Hello\u0000world [[Work/Next/B]]'],
  ['Work/Foo.md',{type:'task',priority:'high',active:null,title:'Foo',tags:{work:true}},'World\n#stuff [[../Target#tag|Alias]]'],
  ['Work/C.md',{type:'task',status:null,due:'2024-12-99',title:['ΟΣ'],active:'false'},''],
  ['X/Other.md',{title:'todo',due:9,field:'mtime',status:true,active:1},'[[/Target.md]] [x](/Work/A.md)'],
  ['Empty.md',{},'Hello world'],
  ['Elsewhere.md',{title:'next',status:'open',tags:['work']},'[[Target]]'],
];
const documents=Object.fromEntries(fixtures.map(([path,value,body])=>[path,'---\n'+JSON.stringify(value)+'\n---\n'+body]));
let plans=0,exact=0,partial=0,scans=0,matches=0,extra=0;
const failures=[],totals={};
const provider=!process.argv.includes('--only-compiler');
for(const [label,resources] of Object.entries({
  plain:{}, task:{'_types/task.md':type}, defaults:{'_types/task.md':typed},
  ids:{'_types/task.md':typed,'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  id_field: uid\n'}
})){
  const files={...resources,...documents};
  for(let i=0;i<cases.length;i+=24){
    const inputs=cases.slice(i,i+24);
    const operations=inputs.map(q=>({...q,op:'explain_query'}));
    const req={op:'collection',files,operations};
    const rust=rustBatch([req])[0].results;
    const a=native.batch([req])[0].results,b=wasm.batch([req])[0].results;
    assert.deepEqual(a,b);
    for(const [j,want] of rust.entries()){
      const got=a[j],op=operations[j];
      if(!want.valid || !isDeepStrictEqual(want,got)){
        failures.push({label,op,want,got});
        continue;
      }
      plans++;
      if(got.exact)exact++;
      else if(got.candidate.kind==='all')scans++;
      else partial++;
      totals[got.candidate.kind]=(totals[got.candidate.kind]??0)+1;
    }
    if(provider){
      const queries=inputs.map(({types,where})=>({op:'query',types,where,clock:instant}));
      const ref=rustBatch([{...req,operations:queries}])[0].results;
      const probe={...req,operations:queries.map(q=>({...q,op:'query_candidates'}))};
      const hits=native.batch([probe])[0].results;
      assert.deepEqual(hits,wasm.batch([probe])[0].results);
      for(const [j,r] of ref.entries()){
        const hit=hits[j];
        if(!hit?.valid || !r?.valid || r.paths.some(p=>!hit.paths.includes(p)) ||
            (hit.exact && !isDeepStrictEqual(hit.paths,r.paths))){
          failures.push({label,query:queries[j],plan:a[j],hit,want:r?.paths});
        }else{
          matches+=r.paths.length;
          extra+=hit.paths.length-r.paths.length;
        }
      }
    }
  }
}
console.log('Query compiler vs Rust',JSON.stringify({plans,exact,partial,scans,matches,extra,totals,differences:failures.length}));
if(failures.length){
  writeFileSync('build/candidate-diffs.json',stringify(failures,2)+'\n');
  process.exitCode=1;
}
