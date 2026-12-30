// Reuse the normal generators and Rust expectations, including 64-bit
// descriptor sizes. The worker only sees a StateView and a typed Mutation.
import {spawnSync} from 'node:child_process';
import {mkdirSync,openSync,closeSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';

const input=resolve(process.env.MDBASE_TEST_DIR||'build','planner-cases.jsonl');
const suites=['files','plans','lifecycle-plans','resource-history','retained',
  'history-differential','body-cache','evolving-planner'];
const options=process.argv.slice(2);
mkdirSync('build',{recursive:true});
if(!options.includes('--reuse')){
  writeFileSync(input,'');
  for(const suite of suites){
    const r=spawnSync(process.execPath,['scripts/'+suite+'.mjs'],{
      env:{...process.env,MDBASE_PLAN_CAPTURE:input},
      stdio:['ignore','inherit','inherit'],
    });
    if(r.error)throw r.error;
    assert.equal(r.status,0,suite+' comparison failed');
  }
}
if(!options.includes('--capture')){
  const selected=options.filter(x=>!x.startsWith('--'));
  for(const backend of selected.length?selected:['native','wasm','embedded']){
    assert(['native','wasm','embedded'].includes(backend));
    const diffs='build/typed-'+backend+'.jsonl';
    const from=openSync(input,'r');
    const out=openSync(diffs,'w');
    let run;
    try{
      run=spawnSync('build/history-bridge',[backend],{stdio:[from,out,'pipe'],encoding:'utf8'});
    }finally{
      closeSync(from);
      closeSync(out);
    }
    if(run.error)throw run.error;
    console.log(backend,run.stderr.trim());
    assert.equal(run.status,0,'inspect '+diffs+' and '+input);
    const stats=JSON.parse(run.stderr.trim());
    assert(stats.histories>=8986&&stats.targeted>0&&stats.indexed>0&&stats.incoming>0&&stats.expanded>0&&stats.rejected>0);
    assert.equal(stats.structured,stats.submit+stats.head+stats.recovery);
    assert.equal(stats.exact,stats.structured,'inspect diagnostic wording with MDBASE_PLAN_MESSAGES');
    assert.equal(readFileSync(diffs).length,0);
  }
  if(!options.includes('--keep'))rmSync(input);
}
