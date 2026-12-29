// Ring plus self-link. Every row starts with two distinct incoming sources.
// Change the first edge and verify a refresh using the resulting count.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';

const {values}=parseArgs({options:{
  binary:{type:'string',default:'build/mdbase'},
  sizes:{type:'string',default:'96,1000,10000'},
  runs:{type:'string',default:'5'}
}});
const runs=Number(values.runs);
const sizes=values.sizes.split(',').map(Number);
assert.ok(Number.isSafeInteger(runs)&&runs>0&&runs<=100);
assert.ok(sizes.every(n=>Number.isSafeInteger(n)&&n>=4&&n<=50000));
const binary=values.binary;
const open={
  native:files=>openNativeSession(files,{executable:binary}),
  wasm:await wasmSessions(readFileSync(binary+'.wasm'))
};
const query={where:'file.backlinks.size() == 2',select:[{name:'in',expr:'file.backlinks'}],limit:2};
const median=times=>{
  times.sort((a,b)=>a-b);
  return +((times[Math.floor((runs-1)/2)]+times[Math.floor(runs/2)])/2).toFixed(3);
};
const source=(i,j)=>'---\nnext: "[[N/'+i+']]"\n---\nBody [[N/'+j+']]';
async function timed(db,n,samples){
  const t=performance.now();
  const answer=await db.query(query);
  const elapsed=performance.now()-t;
  assert.equal(answer.meta.total_count,n);
  assert.equal(answer.diagnostics.length,0);
  assert.equal(answer.results.length,2);
  samples.push(elapsed);
  return answer;
}
for (const count of sizes) {
  const files=Object.fromEntries(Array.from({length:count},(_,i)=>['N/'+(i+1)+'.md',source(i+1,(i+1)%count+1)]));
  for (const [backend,start] of Object.entries(open)){
    const first=[],warm=[],edit=[];
    for(let i=0;i<runs;i++){
      const db=await start(files);
      try{
        const before=await timed(db,count,first);
        assert.deepEqual(before.results[0].values.in,['[[N/1]]','[[N/'+count+']]']);
        assert.deepEqual(await timed(db,count,warm),before);
        assert.equal((await db.sync({'N/1.md':source(1,3)})).valid,true);
        const after=await timed(db,count-2,edit);
        assert.deepEqual(after.results[0],before.results[0]);
      }finally{await db.close();}
    }
    console.log(JSON.stringify({backend,count,runs,medianMs:{first:median(first),warm:median(warm),edit:median(edit)}}));
  }
}
