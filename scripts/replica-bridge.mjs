// Reuse the real Connect fixture with an alternate Planner on one or more
// devices. Rust still owns the device, store, client API, log and verifier.
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import cases from './replica-cases.mjs';
import baseline,{checkConvergence} from './replica-reference.mjs';

const input=cases.map(c=>JSON.stringify(c)).join('\n')+'\n';
const requested=process.argv.slice(2).filter(x=>!x.startsWith('--'));
const matrix=requested.length
  ?requested.map(name=>process.argv.includes('--audit')?[name,'--audit']:[name])
  :[
    ['native'],['wasm'],
    ['rust,native,wasm'],['native,rust,wasm'],
    ['rust,wasm,native'],['wasm,rust,native'],
    ['native,wasm,rust'],['wasm,native,rust'],
    ['native','--audit'],['wasm','--audit'],
  ];
for (const args of matrix) {
  const [layout]=args;
  const r=spawnSync('build/replica-bridge',args,{input,encoding:'utf8',maxBuffer:256*1024*1024});
  if(r.error) throw r.error;
  const lines=r.stdout.trim().split('\n').filter(Boolean);
  if(r.status!==0)throw Error(layout+' stopped at '+cases[lines.length]?.name+'\n'+r.stderr);
  const traces=lines.map(JSON.parse);
  assert.equal(traces.length,cases.length);
  for(const [i,trace] of traces.entries())assert.deepEqual(trace,baseline[i],layout+' '+cases[i].name);
  checkConvergence(traces);
  const counts=JSON.parse(r.stderr.trim());
  const names=new Set(layout.split(','));
  let calls=0,rejected=0;
  for(const engine of names){
    if(engine==='rust'){assert.ok(counts.rust>0);continue;}
    const d=counts[engine];
    assert.ok(d.submit>0 && d.head>0 && d.effects>0);
    calls+=d.submit+d.head+d.recovery;
    rejected+=d.rejections;
  }
  if(!names.has('rust'))assert.equal(counts.rust,0);
  if(args.includes('--audit')){
    assert.equal(counts.audited,calls-rejected);
    assert.equal(counts.refused,rejected);
  }else assert.equal(counts.audited+counts.refused,0);
  console.log(args.join(' '),traces.length,'histories,',traces.flat().length,'observations',JSON.stringify(counts));
}
