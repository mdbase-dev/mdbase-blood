// Compare type declaration and inference costs without reading a user's vault.
// Each scenario opens an unindexed snapshot and then queries the same type.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {snapshot,path} from './bench-data.mjs';

const {values:{binary,size,runs,against}}=parseArgs({options:{against:{type:'string'},binary:{type:'string',default:'build/mdbase'},size:{type:'string',default:'10000'},runs:{type:'string',default:'3'}}});
const n=Number(size),repeat=Number(runs);
assert.ok(Number.isInteger(n)&&n>=100&&n<=50000&&n%20===0&&Number.isInteger(repeat)&&repeat>0&&repeat<=50);
const builds=[];
for(const file of against?[against,binary]:[binary])builds.push({
  file,native:files=>openNativeSession(files,{executable:file}),wasm:await wasmSessions(readFileSync(file+'.wasm'))
});
const source=snapshot(n,false);
const glob='Tasks/*.md';
const expr='file.path.startsWith("Tasks/") && raw.priority > 0 && title.matches("^Task [0-9]+$") && "task" in tags';
const match={path_glob:glob,fields_present:['priority','title','due'],where:{title:{matches:'^Task [0-9]+$'},priority:{gte:1}},expr};
const scenarios={explicit:null,glob:{path_glob:glob},cel:{expr},combined:match};
const summary=list=>{
  list.sort((a,b)=>a-b);
  const i=Math.floor(list.length/2);
  return Number((list.length%2?list[i]:(list[i]+list[i-1])/2).toFixed(2));
};
for(const [scenario,rule] of Object.entries(scenarios)){
  const files={...source};
  if(rule){
    files['_types/task.md']='---\nkind: mdbase.type\nname: task\nmatch: '+JSON.stringify(rule)+'\n'+
      'schema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
    for(let i=0;i<n;i++)files[path(i)]=files[path(i)].replace('type: task\n','');
  }
  for(const backend of ['native','wasm']){
    const timings=new Map(builds.map(b=>[b.file,[]]));
    for(let run=0;run<repeat;run++)for(const build of run%2?[...builds].reverse():builds){
      const start=performance.now();
      const db=await build[backend](files);
      try{
        timings.get(build.file).push(performance.now()-start);
        const result=await db.query({types:['task'],limit:5});
        assert.equal(result.meta.total_count,n);
        assert.deepEqual(result.paths,Array.from({length:5},(_,i)=>path(i)));
      }finally{await db.close()}
    }
    for(const [file,list] of timings)console.log(JSON.stringify({file,backend,scenario,n,runs:repeat,openMs:summary(list)}));
  }
}
