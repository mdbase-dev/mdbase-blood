// Feed both resident engines the same trace. Compare each step with a fresh
// Blood snapshot, then send the pre-operation cuts to Connect's Rust adapter.
// Each source snapshot is immutable and reflects only accepted commits.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {openNativeSession,wasmSessions,wasmEngine,plan,nextFiles} from '../lib/node.mjs';
import {instant,seed,comparable,rustBatch,withRevisions} from './rust-collection.mjs';
import {path,snapshot,query} from './bench-data.mjs';

const dev = process.argv.includes('--dev');
const binary = dev?'build/dev':'build/mdbase';
const bytes = readFileSync(binary+'.wasm');
const module = await WebAssembly.compile(bytes);
const wasm = await wasmSessions(module);
const cold = await wasmEngine(module);
const opts = {now:()=>instant,seed:()=>seed};
const differences = new Map();
let n = 0, syncs = 0, conflicts = 0, failures = 0, commits = 0;
let state = 0xe4913b84;
const random = max=>{
  state = (Math.imul(state,1664525)+1013904223)>>>0;
  return Math.floor(state*max/4294967296);
};
function operation(path,files,i) {
  const base = {op:'update',path};
  if (!files[path]) return {op:'create',path,frontmatter:{
    priority:1+random(5),status:'open',title:'Added '+i,type:'task'
  },body:'Text '+i+'\n'};
  switch(random(16)) {
    case 0: return {op:'delete',path};
    case 1: return {...base,if_revision:'sha256:'+seed,patch:{priority:2}};
    case 2: return {...base,patch:{title:'Task 000000'}};
    case 3: return {...base,add:{tags:['new']},remove:{tags:['area/1']}};
    case 4: return {...base,patch:{priority:8}};
    case 5: return {...base,body:'Revised '+i+' 🦚\n'};
    case 6: return {op:'read',path};
    case 7: return {...base,unset:['priority']};
    case 8: return {...query,limit:random(8),offset:random(4)};
    case 9: return {...query,where:'priority >= 3',group_by:[{field:'status'}]};
    case 10: return {op:'query',types:['task'],select:['title','priority','due'],where:'status != "done"',limit:5};
    case 11: return {...base,patch:{title:'New '+i}};
    case 12: return {...base,patch:{status:random(2)?'open':'done'}};
    default: return {...base,patch:{priority:1+random(5)}};
  }
}

for(let sample=0;sample<16;sample++) {
  const size = 8+random(12);
  let files = snapshot(size,false);
  // A user can externally introduce an invalid duplicate. An unrelated
  // write must report the existing problem without treating it as a new one.
  if (sample % 3 === 0) files[path(1)] = files[path(1)].replace('Task 000001','Task 000000');
  const native = await openNativeSession(files,{...opts,executable:binary});
  const guest = await wasm(files,opts);
  const steps = [];
  try {
    for(let i=0;i<64;i++) {
      const p = path(1+random(size-1));
      if(i%8===7) {
        const delta = {[p]:files[p]?files[p]+'External '+i+'\n':snapshot(size,false)[p]};
        const a = await native.sync(delta);
        assert.deepEqual(await guest.sync(delta),a);
        assert.ok(a.valid);
        files = {...files,...delta};
        syncs++;
      }
      const next = operation(p,files,i);
      const op = i===0 && sample%3===0 ? {op:'update',path:path(1),patch:{priority:4}} : next;
      if (op.op==='update' || op.op==='create' || op.op==='delete') Object.assign(op,{clock:instant,seed});
      if(op.op==='query') op.clock = instant;
      const reference = plan(cold,files,op,opts);
      if(i%13===4) {
        const stale = {ifVersion:native.version-1};
        const loser = await native.run(op,stale);
        assert.deepEqual(await guest.run(op,stale),loser);
        assert.equal(loser.error.code,'concurrent_modification');
        conflicts++;
      }
      const {version,...result} = await native.run(op);
      assert.deepEqual(await guest.run(op),{version,...result});
      // A plan describes its input. A committed run describes its output.
      const after = reference.valid && Object.keys(reference.changes).length ? nextFiles(files,reference) : files;
      if(after!==files) reference.catalog = cold({op:'collection',files:after,operations:[{op:'describe'}]}).results[0];
      assert.deepEqual(result,reference,'resident vs cold sample '+sample+' step '+i);
      steps.push({files,op,actual:result.results[0]});
      if(result.valid && Object.keys(result.changes).length) {
        files = nextFiles(files,result);
        commits++;
      }
      if(!result.valid) failures++;
      if(i%8===7) {
        for(const db of [native,guest]) {
          assert.deepEqual(await db.snapshot(),{...files});
          const validation = await db.plan({op:'validate_all'});
          assert.deepEqual(validation.results,plan(cold,files,{op:'validate_all'}).results);
        }
      }
    }
  } finally {
    await native.close();
    await guest.close();
  }
  const wanted = rustBatch(steps.map(({files,op})=>({op:'collection',files,operations:[op]})));
  for(let i=0;i<steps.length;i++) {
    const {op,actual} = steps[i];
    const got = comparable(actual,op.op);
    const want = comparable(withRevisions(wanted[i].results[0]),op.op);
    if (!isDeepStrictEqual(got,want)) {
      const kind = op.op + ' ' + (op.patch ? Object.keys(op.patch).join(',') : '') + ' ' + (want.error?.code ?? 'result');
      if (!differences.has(kind)) differences.set(kind,{sample,i,op,got,want,n:0});
      differences.get(kind).n++;
    }
    n++;
  }
}
if (differences.size) {
  for (const [kind,example] of differences) console.error(kind, example.n,'differences, first sample',example.sample,'command',example.i);
  const {got,want} = differences.values().next().value;
  assert.deepEqual(got,want);
}
console.log('Resident native + WASM vs cold Blood and Rust',n,'commands,',commits,'commits,',failures,'rejected operations,',syncs,'imports,',conflicts,'stale commands');
