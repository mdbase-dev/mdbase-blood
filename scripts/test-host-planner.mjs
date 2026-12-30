// Exercise Connect's real Rust runtime layers around each planner. Compile
// test sources once. Target selection happens only in the Core dispatch
// hook, and all requests stay on this host.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {closeSync,existsSync,mkdirSync,mkdtempSync,openSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';

const root=resolve('build/planner-hosts');
const {values}=parseArgs({options:{
  targets:{type:'string',default:'rust,embedded,native,wasm'},
  suites:{type:'string',default:''},
  'pause-ingest':{type:'boolean',default:false}
}});
const targets=values.targets.split(',');
assert.equal(targets[0],'rust','Run the Rust baseline first');
assert.equal(new Set(targets).size,targets.length);
assert(targets.every(t=>['rust','native','embedded','wasm'].includes(t)));
const all=JSON.parse(readFileSync('build/host-suites.json','utf8'));
const suites=all.filter(s=>values.suites.split(',').some(prefix=>s.startsWith(prefix)));
assert(suites.length&&new Set(suites).size===suites.length);
mkdirSync(root,{recursive:true});

function run(suite,target){
  assert.match(suite,/^[a-z0-9_-]+$/);
  const program=resolve('build/host-'+suite);
  assert(existsSync(program),'Missing test executable '+program);
  const prefix=join(root,suite+'-'+target);
  const log=prefix+'.log',file=prefix+'.tsv';
  const temp=mkdtempSync(join(process.env.MDBASE_TEST_DIR??resolve('build'),'runtime-'));
  const env={...process.env,MDBASE_TEST_DIR:temp,TMPDIR:temp,MDBASE_PLANNER_LOG:file,
    MDBASE_TEST_DIGEST_BIN:resolve('build/host-digests'),MDBASE_PLANNER_TARGET:target};
  delete env.MDBASE_TEST_INGEST_BARRIER;
  const controlled=suite==='local-host-ingest_crash'&&values['pause-ingest'];
  if(controlled){
    env.MDBASE_TEST_INGEST_BARRIER=join(temp,'type-barrier');
    mkdirSync(env.MDBASE_TEST_INGEST_BARRIER);
  }
  const fd=openSync(log,'w');
  writeFileSync(file,'');
  let result;
  try{
    result=spawnSync(program,['--test-threads=1'],{env,stdio:['ignore',fd,fd],timeout:1200000});
    if(controlled&&result.status===0){
      const dir=env.MDBASE_TEST_INGEST_BARRIER;
      const files=readdirSync(dir);
      const writers=files.filter(s=>s.endsWith('.writer'));
      assert.equal(writers.length,2,'Two interrupted imports must reach the barrier. Rebuild planner-host-tests.');
      assert.equal(files.length,6,'The observers must replay both pending declarations');
      for(const name of writers){
        const mutation=readFileSync(join(dir,name));
        assert(mutation.length>0);
        for(const side of ['first','second']){
          const replay=readFileSync(join(dir,name.replace(/writer$/,side)));
          assert(mutation.equals(replay),'The replayed declaration changed');
        }
      }
    }
  }finally{
    closeSync(fd);
    rmSync(temp,{recursive:true,force:true});
  }
  const text=readFileSync(log,'utf8');
  const stats=text.match(/^test result: ok\. (\d+) passed; 0 failed; (\d+) ignored; 0 measured; 0 filtered out;/m);
  if(result.error||!stats||result.status!==0){
    const issue=text.indexOf('\nfailures:\n');
    throw Error(log+' failed ('+(result.error||result.signal||result.status)+')\n'+
      (issue<0?text.slice(-1400):text.slice(issue,issue+2500)));
  }
  const passed=Number(stats[1]),ignored=Number(stats[2]);
  const names=[...text.matchAll(/^test (.*?) \.\.\. (ok|ignored(?:,.*)?)$/gm)].map(row=>row[1]+' '+row[2]).sort();
  assert.equal(names.length,passed+ignored,log);
  const calls=new Map();
  const total=[0,0,0];
  for(const line of readFileSync(file,'utf8').split('\n')){
    if(!line)continue;
    const [name,...counts]=line.split('\t');
    assert.equal(counts.length,3,line);
    const entry=calls.get(name)??[0,0,0];
    for(let i=0;i<3;i++){
      const n=Number(counts[i]);
      assert(Number.isSafeInteger(n)&&n>=0,line);
      entry[i]+=n;
      total[i]+=n;
    }
    calls.set(name,entry);
  }
  if(controlled){
    for(const test of ['power_loss_image_mid_ingest_converges','sigkill_mid_ingest_converges'])
      assert.deepEqual(calls.get(test),[30,32,0],test+' did not execute the controlled schedule');
    console.log(target,'both interrupted imports replayed the original type mutation twice');
  }
  // A sub-process may do work on a helper thread. Track it but never
  // count its name as another test.
  const direct=names.filter(name=>name.endsWith(' ok')&&calls.has(name.slice(0,-3))).length;
  return {passed,ignored,names,total,direct,calls:Object.fromEntries([...calls].sort())};
}

function compact({names,calls,...out}){
  return out;
}
const reference={},runs={};
for(const target of targets){
  const aggregate={passed:0,ignored:0,direct:0,total:[0,0,0]};
  const failures=[];
  const results={};
  for(const name of suites){
    try{
      const summary=run(name,target);
      if(target==='rust')reference[name]=summary;
      else assert.deepEqual(summary,reference[name],name+' changed test coverage or per-thread planner calls');
      for(const k of ['passed','ignored','direct'])aggregate[k]+=summary[k];
      summary.total.forEach((n,i)=>aggregate.total[i]+=n);
      results[name]=compact(summary);
      console.log(target,name,summary.passed,'passed,',summary.ignored,'ignored,',summary.direct,
        'called planner,',summary.total.join('/'),'submit/head/recovery');
    }catch(error){
      console.error(name,String(error).slice(0,3000));
      failures.push(name);
    }
  }
  runs[target]={aggregate,results,failures};
  console.log(target,'total',JSON.stringify(aggregate),'failures',failures.join(',')||'none');
  writeFileSync(join(root,'results-'+targets.join('-')+(values['pause-ingest']?'-scheduled':'')+'.json'),JSON.stringify(runs,null,2)+'\n');
  if(failures.length)process.exit(1);
  if(!values.suites)assert(aggregate.direct>0&&aggregate.total[0]>0&&aggregate.total[1]>0);
}
