// Interleaved public API comparisons. Each arm gets an independent process,
// worker, directory, journal and local database. No copy of the test vault is
// retained. See docs/folder-performance.md for examples.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,realpathSync,readdirSync} from 'node:fs';
import {loadavg} from 'node:os';
import {resolve,join} from 'node:path';
import {parseArgs} from 'node:util';

const {values,positionals}=parseArgs({allowPositionals:true,options:{
  resume:{type:'string'},rounds:{type:'string',default:'4'},runs:{type:'string',default:'7'},
  'query-runs':{type:'string'},warmups:{type:'string',default:'0'},
  reopens:{type:'string',default:'3'},size:{type:'string'},targets:{type:'boolean'},
}});
const n=Number(values.rounds);
assert(Number.isSafeInteger(n)&&n>0&&n<=100);
const arms=positionals.map(spec=>{
  const [label,variant,dir='.',width,...extra]=spec.split(':');
  const [backend,policy,...rest]=(variant??'').split('+');
  if(policy!==undefined) {
    assert(!rest.length&&!values.targets&&['events','targets'].includes(policy)&&
      ['native','wasm','standalone'].includes(backend),'Expected a Blood backend with +events or +targets');
  }
  assert(!extra.length&&(width===undefined||backend==='standalone'&&['1','2','4'].includes(width)),
    'Expected label:backend[:directory[:readers]], with readers limited to standalone at 1, 2 or 4');
  assert(label&&backend&&/^[\w-]+$/.test(label),'Expected label:backend[:directory]');
  const root=realpathSync(dir);
  const files=['build/mdbase','scripts/bench-local.mjs','package.json',
    ...readdirSync(join(root,'lib'),{recursive:true}).filter(f=>f.endsWith('.mjs')).sort().map(f=>join('lib',f))];
  if(existsSync(join(root,'scripts/folder-fixture.mjs')))files.push('scripts/folder-fixture.mjs');
  if(backend==='wasm')files.push('build/mdbase.wasm');
  if(backend==='rust')files.push('.reference/node/rust.node');
  if(backend==='standalone')files.push('build/mdbase-local');
  if(backend.startsWith('hybrid'))files.push('build/hybrid.node','build/libmdbase.so');
  return {label,backend,...(policy?{policy}:{}),root,files,...(backend==='standalone'?{readers:width??'1'}:{})};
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
const settings={type:'settings',node:process.version,rounds:n,arms,args,
  testDir:realpathSync(env.MDBASE_TEST_DIR),vault:values.size?null:realpathSync(env.MDBASE_TEST_VAULT)};
const order=r=>r%2?arms.toReversed():arms;
// Resume only a verified prefix of whole rounds. Repeat the interrupted
// round in its entirety. Never mix incomplete pairs from different runs.
if(values.resume) {
  const lines=readFileSync(values.resume,'utf8').split('\n');
  lines.pop(); // trailing newline or a partially written line
  assert.deepEqual(JSON.parse(lines.shift()),settings,'benchmark settings or inputs changed');
  const rounds=Math.min(n,Math.floor(lines.length/arms.length));
  for(let r=0;r<rounds;r++)for(const arm of order(r)){
    const row=JSON.parse(lines[results.length]);
    assert.deepEqual([row.type,row.round,row.label,row.backend],['sample',r+1,arm.label,arm.backend]);
    assert(row.proof&&row.loads.length&&row.measurements.reopen.length===Number(values.reopens));
    if(results.length)assert.equal(row.proof,results[0].proof,'resumed round result mismatch');
    results.push(row);
  }
}
print(settings);
for(const row of results)print(row);
for(let r=results.length/arms.length;r<n;r++){
  // Matched pairs run in forward then reverse order to limit drift.
  for(const arm of order(r)){
    const start=new Date().toISOString(),load=loadavg();
    const childEnv=arm.readers?{...env,BLOOD_THREADS:arm.readers}:env;
    const run=spawnSync(process.execPath,[...args,'--backend',arm.backend,...(arm.policy?['--'+arm.policy]:[])],{env:childEnv,cwd:arm.root,
      encoding:'utf8',maxBuffer:1024*1024});
    if(run.error)throw run.error;
    assert.equal(run.status,0,[arm.label,run.signal,run.stdout,run.stderr].join('\n'));
    const rows=run.stdout.split('\n').filter(s=>s.startsWith('{')).map(JSON.parse);
    assert.equal(rows.length,1);
    const [row]=rows;
    assert(row.proof&&row.loads.length&&row.measurements.reopen.length===Number(values.reopens));
    assert.equal(row.backend,arm.backend);
    if(arm.policy)assert.equal(row.writeCheck,arm.policy);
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
