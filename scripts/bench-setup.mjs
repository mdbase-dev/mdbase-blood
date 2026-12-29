// Time installation reviews on a resident snapshot. Reuse the app and
// verify that the assessment covers every file and is independent of order.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {snapshot} from './bench-data.mjs';

const {values:{binary,size,runs,against}}=parseArgs({options:{against:{type:'string'},binary:{type:'string',default:'build/mdbase'},size:{type:'string',default:'10000'},runs:{type:'string',default:'3'}}});
const n=+size,repeat=+runs;
assert.ok(Number.isSafeInteger(n)&&n>0&&n<=50000&&Number.isSafeInteger(repeat)&&repeat>0);
const builds=[];
for(const file of against?[against,binary]:[binary])builds.push({
  file,native:files=>openNativeSession(files,{executable:file}),wasm:await wasmSessions(readFileSync(file+'.wasm'))
});
const app=JSON.parse(readFileSync('examples/setup/reading.json'));
const library=readFileSync('examples/setup/Library.base','utf8');
const notes=Object.entries(snapshot(n,false));
notes.push(['Library.base',library]);
const median=list=>{
  list.sort((a,b)=>a-b);
  const i=Math.floor(list.length/2);
  return Number((list.length%2?list[i]:(list[i]+list[i-1])/2).toFixed(2));
};
let reference,reported;
for(const backend of ['native','wasm']){
  const times=new Map(builds.map(b=>[b.file,[]]));
  for(let run=0;run<repeat;run++)for(const build of run%2?[...builds].reverse():builds){
    const files=Object.fromEntries(run%2?[...notes].reverse():notes);
    const db=await build[backend](files);
    try {
      const start=performance.now();
      const result=await db.assessSetup(app);
      const ms=performance.now()-start;
      assert.ok(result.applicable);
      assert.equal(result.files[0].action,'promote');
      assert.equal(result.files[0].path,'Library.base');
      assert.equal(result.assessment_digest,reference??=result.assessment_digest);
      assert.equal(result.collection_revision,reported??=result.collection_revision);
      times.get(build.file).push(ms);
    }finally{await db.close()}
  }
  for(const [file,values] of times)console.log(JSON.stringify({
    backend,file,records:n,runs:repeat,median_ms:median(values),head:reported,review:reference
  }));
}
