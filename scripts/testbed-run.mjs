// A portable report bundles both official evidence records and the full
// observed transcripts. Offline checks recompute their digests, cross-check
// the two engines and identify the exact binaries and adapter sources.
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const targets=['native','wasm'];
const name='build/testbed.json';
const digest=data=>'sha256:'+createHash('sha256').update(data).digest('hex');
function canonical(v){
  if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
  if(!v||typeof v!=='object')return JSON.stringify(v);
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
}
const hash=v=>digest(canonical(v));
function artifacts(){
  const list=['build/mdbase','build/mdbase.wasm','package.json','examples/fieldwork.mjs',
    'examples/tasks/_types/task.md','examples/tasks/Tasks/Print maps.md','test/runtime-fixture.mjs',
    'scripts/testbed-source','scripts/spec-source','scripts/testbed.mjs','scripts/testbed-run.mjs',
    'scripts/testbed-interop.mjs','scripts/testbed-runtime.mjs',
    ...readdirSync('lib').filter(k=>k.endsWith('.mjs')).map(f=>'lib/'+f)];
  return Object.fromEntries(list.map(f=>[f,digest(readFileSync(f))]));
}

async function execute(){
  const root=resolve(execFileSync('scripts/testbed-source',[],{encoding:'utf8'}).trim());
  const {loadTestbed,runTestbed,portableDigest}=await import(pathToFileURL(root+'/src/index.mjs'));
  const suite=loadTestbed();
  const spec=readFileSync(root+'/../../REVISION','utf8').trim();
  const inventory=suite.scenarios.map(({id,profile,expect})=>({id,profile,entries:portableDigest(expect.entries)}));
  const report={spec,artifacts:artifacts(),suite:portableDigest(suite),inventory,targets:{}};
  for(const backend of targets){
    const run=await runTestbed({adapter:'scripts/testbed.mjs',adapterArgs:[backend],timeoutMs:25000});
    for(const result of run.results){
      if(!result.pass)throw Error(result.id+' '+JSON.stringify(result.mismatch));
    }
    assert.equal(run.results.length,suite.scenarios.length);
    assert.equal(run.evidence.result,'pass');
    const transcripts=run.results.map(r=>r.transcript);
    report.targets[backend]={evidence:run.evidence,transcripts};
    console.log(backend,run.results.length+'/'+inventory.length,'official transcripts passed',portableDigest(run.evidence));
  }
  verify(report);
  const temp=name+'.'+process.pid;
  writeFileSync(temp,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  renameSync(temp,name);
}

export function verify(report){
  assert.match(report.spec,/^[0-9a-f]{40}$/);
  assert.match(report.suite,/^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(report.artifacts,artifacts(),'Testbed report does not cover current binaries and adapters');
  assert.equal(report.inventory.length,16);
  assert.equal(new Set(report.inventory.map(r=>r.id)).size,16);
  for(const target of targets){
    const {evidence,transcripts}=report.targets[target];
    assert.equal(evidence.implementation.target,target);
    assert.equal(evidence.result,'pass');
    assert.equal(evidence.scenarios.length,report.inventory.length);
    assert.equal(transcripts.length,report.inventory.length);
    for(const [i,row] of report.inventory.entries()){
      const item=evidence.scenarios[i];
      const tx=transcripts[i];
      assert.equal(item.id,row.id);
      assert.equal(item.profile,row.profile);
      assert.equal(item.result,'pass');
      assert.equal(tx.scenario_id,item.id);
      assert.deepEqual(tx.implementation,evidence.implementation);
      assert.equal(hash(tx),item.transcript_digest);
      assert.equal(hash(tx.entries),row.entries);
      assert.deepEqual(tx.entries,report.targets.native.transcripts[i].entries);
    }
  }
  console.log('Verified',name,hash(report),'against artifacts and transcript digests');
}

if(import.meta.main){
  if(process.argv[2]==='--verify')verify(JSON.parse(readFileSync(name,'utf8')));
  else await execute();
}
