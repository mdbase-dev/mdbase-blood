// Interleaved public API comparisons. Each arm gets an independent process,
// worker, directory, journal and local database. No copy of the test vault is
// retained. See docs/folder-performance.md for examples.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {loadavg} from 'node:os';
import {resolve,join} from 'node:path';
import {parseArgs} from 'node:util';

const {values,positionals}=parseArgs({allowPositionals:true,options:{
  rounds:{type:'string',default:'4'},runs:{type:'string',default:'7'},
  'query-runs':{type:'string'},warmups:{type:'string',default:'0'},
  reopens:{type:'string',default:'3'},size:{type:'string'},targets:{type:'boolean'},
}});
const n=Number(values.rounds);
assert(Number.isSafeInteger(n)&&n>0&&n<=100);
const arms=positionals.map(spec=>{
  const [label,backend,dir='.']=spec.split(':');
  assert(label&&backend&&/^[\w-]+$/.test(label),'Expected label:backend[:directory]');
  const root=realpathSync(dir);
  const files=['build/mdbase','lib/local-folder.mjs'];
  if(backend==='wasm')files.push('build/mdbase.wasm');
  if(backend==='rust')files.push('.reference/node/rust.node');
  if(backend==='standalone')files.push('build/mdbase-local');
  if(backend.startsWith('hybrid'))files.push('build/hybrid.node','build/libmdbase.so');
  return {label,backend,root,files};
});
assert(arms.length && new Set(arms.map(a=>a.label)).size===arms.length);
const stamp=arm=>arm.files.map(f=>createHash('sha256').update(readFileSync(join(arm.root,f))).digest('hex'));
for(const arm of arms)arm.initial=stamp(arm);
const env={...process.env,MDBASE_TEST_DIR:resolve(process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build'),
  MDBASE_TEST_VAULT:resolve(process.env.MDBASE_TEST_VAULT??'../mdbase-test-vault')};
const args=['--no-warnings','scripts/bench-local.mjs','--samples','--runs',values.runs,'--reopens',values.reopens,
  '--warmups',values.warmups,'--query-runs',values['query-runs']??values.runs,
  ...(values.size?['--size',values.size]:['--vault']),...(values.targets?['--targets']:[])];
const results=[];
const print=v=>console.log(JSON.stringify(v));
const median=xs=>{
  const mid=xs.length>>1,s=xs.toSorted((a,b)=>a-b);
  return +((s[mid]+s[(s.length-1)>>1])/2).toFixed(3);
};
print({type:'settings',node:process.version,rounds:n,arms,args});
for(let r=0;r<n;r++){
  // Matched pairs run in forward then reverse order to limit drift.
  for(const arm of (r%2?arms.toReversed():arms)){
    const start=new Date().toISOString(),load=loadavg();
    const run=spawnSync(process.execPath,[...args,'--backend',arm.backend],{env,cwd:arm.root,
      encoding:'utf8',maxBuffer:1024*1024});
    if(run.error)throw run.error;
    assert.equal(run.status,0,[arm.label,run.signal,run.stdout,run.stderr].join('\n'));
    const rows=run.stdout.split('\n').filter(s=>s.startsWith('{')).map(JSON.parse);
    assert.equal(rows.length,1);
    const [row]=rows;
    assert(row.proof&&row.loads.length&&row.measurements.reopen.length===Number(values.reopens));
    assert.equal(row.backend,arm.backend);
    if(results.length)assert.equal(row.proof,results[0].proof,'record, query, edit, external or reopened result mismatch');
    const data={type:'sample',round:r+1,label:arm.label,start,load,...row};
    print(data);
    results.push(data);
  }
}
for(const arm of arms){
  assert.deepEqual(stamp(arm),arm.initial,'an artifact changed during measurement');
  const samples=results.filter(r=>r.label===arm.label);
  const medians={},all={};
  for(const k of Object.keys(samples[0].measurements)){
    medians[k]=median(samples.map(row=>row[k]));
    all[k]=median(samples.flatMap(row=>row.measurements[k]));
  }
  const loads=samples.flatMap(row=>row.loads.map(([one])=>one));
  const timing={type:'summary',label:arm.label,ms:medians,pooled:all,load:[Math.min(...loads),median(loads),Math.max(...loads)]};
  if(samples[0].planner){
    timing.calls=samples.map(r=>r.planner);
    timing.perSaveMs=median(samples.map(({planner:p})=>(p.saveSubmitNs+p.saveHeadNs+p.saveRecoveryNs)/1e6/p.saveSubmit));
    timing.totalPlanningMs=median(samples.map(({planner:p})=>(p.submitNs+p.headNs+p.recoveryNs)/1e6));
  }
  print(timing);
}
