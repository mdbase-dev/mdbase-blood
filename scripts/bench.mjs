// Serial, deterministic snapshot benchmark. A sample includes the complete
// UTF-8 wire format, catalog load, query/validation, and response, without
// directory scanning. Native starts a process. WASM reuses the module.
import {readFileSync} from 'node:fs';
import {rustBytes, requestForRust, withRevisions, instant} from './rust-collection.mjs';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';

const {values} = parseArgs({options:{
  rust:{type:'boolean',default:false},
  sizes:{type:'string',default:'1000,10000'},
  runs:{type:'string',default:'3'},
  workloads:{type:'string',default:'describe,query'},
  backend:{type:'string',default:'both'},
  build:{type:'string',default:'build'},
}});
const sizes = values.sizes.split(',').map(Number);
const runs = Number(values.runs);
assert(sizes.every(n=>Number.isSafeInteger(n)&&n>0&&n<=50000) && Number.isSafeInteger(runs)&&runs>=1);
const type = readFileSync('examples/tasks/_types/task.md','utf8');
const backends = new Map();
if (['both','native'].includes(values.backend)) backends.set('native',nativeEngine(values.build+'/mdbase'));
if (['both','wasm'].includes(values.backend)) backends.set('wasm',await wasmEngine(readFileSync(values.build+'/mdbase.wasm')));
assert.ok(backends.size);

const path = i => 'Tasks/'+String(i).padStart(6,'0')+'.md';
function snapshot(n, links) {
  const files = {'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n','_types/task.md':type};
  for (let i = 0; i<n; i++) {
    const id = String(i).padStart(6,'0');
    const due = '2027-01-'+String(1+i%28).padStart(2,'0');
    files[path(i)] = [
      '---','type: task','title: Task '+id,'status: '+(i%4?'open':'done'),
      'priority: '+(1+i%5),'due: '+due,'tags: [task, area/'+i%11+']','---',
      'A short note for task '+id+'.',links?'See [['+path((i+1)%n).slice(0,-3)+']].':'',''
    ].join('\n');
  }
  return files;
}
const clock = instant;
const query = {op:'query',types:['task'],where:'status == "open" && priority <= 3',select:['title','due'],
  order_by:[{field:'priority'},{field:'due'}],limit:25,clock};
const op = {
  describe: [{op:'describe'}],
  query: [query],
  read: [{op:'read',path:path(0)}],
  validate:[{op:'validate_all'}],
  links:[{op:'validate_all'}],
  repeat:Array.from({length:5},()=>query)
};
function check(name,n,report) {
  assert.deepEqual(report.changes,{});
  assert.equal(report.results.length,op[name].length);
  for (const r of report.results) {
    assert.equal(r.valid,true,JSON.stringify(r.diagnostics?.slice(0,2)??r.error));
    if (r.records!==undefined) assert.equal(r.records,n);
    if (r.meta) {
      let count = 0;
      for (let i=0;i<n;i++) if (i%4 && i%5<3) count++;
      assert.equal(r.meta.total_count,count);
      assert.equal(r.results.length,Math.min(25,count));
      assert.deepEqual(r.diagnostics,[]);
    }
  }
}
for (const n of sizes) {
  for (const name of values.workloads.split(',')) {
    assert.ok(Object.hasOwn(op,name));
    const request = {op:'collection',files:snapshot(n,name==='links'),operations:op[name]};
    const input = JSON.stringify(request)+'\n';
    let golden;
    let expected;
    for (const [backend,engine] of backends) {
      const times = [];
      for (let run=0;run<runs;run++) {
        const t0 = performance.now();
        const bytes = engine.replay(input);
        times.push(performance.now()-t0);
        const reply = JSON.parse(Buffer.from(bytes));
        assert.equal(reply.rejected,0);
        check(name,n,reply.results[0]);
        golden ??= reply.results[0].results;
        assert.deepEqual(reply.results[0].results, golden);
        expected ??= reply.digest;
        assert.equal(reply.digest,expected);
      }
      times.sort((a,b)=>a-b);
      console.log(JSON.stringify({backend,name,n,bytes:Buffer.byteLength(input),runs,digest:expected,
        median_ms:+times[Math.floor(times.length/2)].toFixed(2),min_ms:+times[0].toFixed(2),max_ms:+times.at(-1).toFixed(2)}));
    }
    if (values.rust && ['read','query','repeat'].includes(name)) {
      const times = [];
      const rustInput = requestForRust(request)+'\n';
      for (let run=0;run<runs;run++) {
        const t0 = performance.now();
        const bytes = rustBytes(rustInput);
        times.push(performance.now()-t0);
        assert.deepEqual(JSON.parse(bytes).results.map(withRevisions), golden);
      }
      times.sort((a,b)=>a-b);
      console.log(JSON.stringify({backend:'rust-fixture',name,n,bytes:Buffer.byteLength(rustInput),runs,validated:true,
        median_ms:+times[Math.floor(times.length/2)].toFixed(2),min_ms:+times[0].toFixed(2),max_ms:+times.at(-1).toFixed(2)}));
    }
  }
}
