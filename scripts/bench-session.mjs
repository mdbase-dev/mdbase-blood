// Measure an interactive workload. Warm timings include host serialization,
// IPC / ABI, execution and JS decoding, not file scanning or module compile.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {openNativeSession, wasmSessions} from '../lib/node.mjs';
import {path,query,snapshot} from './bench-data.mjs';

const {values} = parseArgs({options:{
  sizes:{type:'string',default:'1000,10000'}, runs:{type:'string',default:'12'},
  backend:{type:'string',default:'both'}, dev:{type:'boolean',default:false},
  workloads:{type:'string',default:'read,query,sync'}
}});
const sizes = values.sizes.split(',').map(Number);
const runs = Number(values.runs);
assert(sizes.every(n=>Number.isSafeInteger(n)&&n>0&&n<=50000) && Number.isSafeInteger(runs)&&runs>=1);
const binary = values.dev ? 'build/dev' : 'build/mdbase';
const hosts = new Map();
if (['both','native'].includes(values.backend)) hosts.set('native',files=>openNativeSession(files,{executable:binary}));
if (['both','wasm'].includes(values.backend)) hosts.set('wasm',await wasmSessions(readFileSync(binary+'.wasm')));
assert.ok(hosts.size);
const round = t=> Number(t.toFixed(3));
for(const n of sizes) {
  const files = snapshot(n,false);
  let count = 0;
  for(let i=0;i<n;i++) if(i%4 && i%5<3) count++;
  let expected;
  for(const [backend,open] of hosts) {
    const start = performance.now();
    const db = await open(files);
    const open_ms = round(performance.now()-start);
    try {
      assert.equal(db.catalog.records,n);
      console.log(JSON.stringify({backend,n,open_ms}));
      for(const name of values.workloads.split(',')) {
        const times = [];
        const reps = ['sync','write','validate'].includes(name) ? Math.min(runs,5) : runs;
        for (let i=0;i<=reps;i++) {
          const key = path(i%n);
          const op = {
            read:()=>db.read(key),
            query:()=>db.query(query),
            validate:()=>db.execute({op:'validate_all'}),
            sync:()=>db.sync({[key]:files[key]+'Updated '+i}),
            write:()=>db.update(key,{priority:5-i%4})
          }[name];
          assert.ok(op);
          const t0 = performance.now();
          const row = await op();
          const time = performance.now()-t0;
          if(i) times.push(time);
          assert.equal(row.valid,true);
          if(name==='read') assert.equal(row.path,key);
          if(name==='query') {
            if(!values.workloads.split(',').slice(0,values.workloads.split(',').indexOf('query')).includes('write')) {
              assert.equal(row.meta.total_count,count);
              assert.equal(row.results.length,Math.min(25,count));
            }
            expected ??= row;
            assert.deepEqual(row,expected);
          }
          if(name==='sync') assert.ok(row.version>1);
        }
        times.sort((a,b)=>a-b);
        const at = p=>round(times[Math.ceil(p*reps)-1]);
        console.log(JSON.stringify({backend,n,name,runs:reps,median_ms:at(.5),p95_ms:at(.95)}));
      }
    } finally { await db.close(); }
  }
}
