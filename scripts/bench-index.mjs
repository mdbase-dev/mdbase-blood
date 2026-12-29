// Measure three paths separately. Opening, sync, source generation and
// correctness checks are outside the timers. Each timed query crosses the ABI.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions,wasmEngine} from '../lib/node.mjs';
import {query,snapshot,path} from './bench-data.mjs';

const {values} = parseArgs({options:{
  dev:{type:'boolean'}, runs:{type:'string',default:'12'}, size:{type:'string',default:'10000'}
}});
const runs=Number(values.runs), n=Number(values.size);
assert.ok(Number.isSafeInteger(n) && n>=500 && n<=50000 && Number.isSafeInteger(runs) && runs>0 && runs<=100);
const file=values.dev?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(file+'.wasm'));
const cold=await wasmEngine(module);
const engines={native:files=>openNativeSession(files,{executable:file}), wasm:await wasmSessions(module)};
const stat='x-blood-index';
const sources=snapshot(n,false);
const baseline=cold({op:'collection',files:sources,operations:[query]}).results[0];
const changedFiles={...sources,[path(0)]:sources[path(0)].replace('status: done','status: open')};
const modified=cold({op:'collection',files:changedFiles,operations:[query]}).results[0];
assert.equal(modified.meta.total_count,baseline.meta.total_count+1);
assert.equal(modified.paths[0],path(0));
const round=x=>Number(x.toFixed(3));

for(const [backend,start] of Object.entries(engines)) {
  const db=await start(sources);
  try {
    const samples={build:[],reuse:[],refresh:[]};
    for(let i=0;i<=runs;i++) {
      // A distinct but logically equivalent predicate on each pass. The
      // initial pass warms the engine and does not contribute a timing.
      const request={...query,where:query.where+' '.repeat(i),[stat]:true};
      for(const mode of Object.keys(samples)) {
        if(mode==='refresh') assert.ok((await db.sync({[path(0)]:changedFiles[path(0)]})).valid);
        const t=performance.now();
        const result=await db.query(request);
        const elapsed=performance.now()-t;
        if(i) samples[mode].push(elapsed);
        const stats=result.meta[stat];
        assert.equal(stats.mode,mode);
        assert.equal(stats.evaluated,{build:n,reuse:0,refresh:1}[mode]);
        delete result.meta[stat];
        assert.deepEqual(result,mode==='refresh'?modified:baseline);
      }
      assert.ok((await db.sync({[path(0)]:sources[path(0)]})).valid);
    }
    for(const [mode,list] of Object.entries(samples)) {
      list.sort((a,b)=>a-b);
      const p=f=>round(list[Math.ceil(f*runs)-1]);
      console.log(JSON.stringify({backend,n,runs,mode,median_ms:p(0.5),p95_ms:p(0.95)}));
    }
  } finally { await db.close(); }
}
