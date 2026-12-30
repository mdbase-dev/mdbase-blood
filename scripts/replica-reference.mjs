// Exercise the actual Replica with in-memory stores, including reopening
// the same store before connecting. A trace emits all submissions and reads.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import cases from './replica-cases.mjs';

const input=cases.map(c=>JSON.stringify(c)).join('\n')+'\n';
const oracle=spawnSync('build/replica-oracle',{input,encoding:'utf8',maxBuffer:256*1024*1024});
if(oracle.error)throw oracle.error;
if(oracle.status!==0){
  const at=oracle.stdout.trim().split('\n').filter(Boolean).length;
  throw Error('Reference stopped at '+cases[at]?.name+'\n'+oracle.stderr);
}
const traces=oracle.stdout.trim().split('\n').map(JSON.parse);
assert.equal(traces.length,cases.length);
export function checkConvergence(traces) {
  for(const [i,rows] of traces.entries()){
    const {devices,name,steps}=cases[i];
    assert.equal(rows.length,steps.filter(x=>x.read||x.ops).length,name);
    for(const row of rows.slice(-devices)){
      assert.equal(row.pending,0,name);
      assert.deepEqual(row.confirmed,rows.at(-1).confirmed,name);
      assert.equal(row.through,rows.at(-1).through,name);
    }
  }
  // Keep an independent upstream expectation in addition to the two
  // implementations. These rows correspond to tests/engine/update_replay.rs.
  const fixture='.reference/replica/runtime/conformance/determinism/update-replay.expected.json';
  const official=JSON.parse(readFileSync(fixture,'utf8'));
  const title=s=>s?s[0].toUpperCase()+s.slice(1):null;
  const selected=cases.flatMap(({name,steps},i)=>{
    if(!name.startsWith('update replay '))return [];
    const row=traces[i].at(-2),rc=row.receipts['11'];
    return [{requireLive:steps.find(x=>x.key===11).ops[0].op==='update_live',
      delete:steps.some(x=>x.key===12),doc:row.confirmed['1']?.document??null,
      state:title(rc.state),status:title(rc.status),problem:rc.error}];
  });
  assert.deepEqual(selected,official);
}
checkConvergence(traces);
console.log('Rust reference',cases.length,'converged traces,',traces.flat().length,'observations, upstream deletion policy results match');
export default traces;
