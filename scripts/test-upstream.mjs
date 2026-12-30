// Run unmodified assertions from the pinned Connect checkout. The only
// substitution in Core is dispatch at its public planner entry point.
import assert from 'node:assert/strict';
import {closeSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const fault='tests::disk::blood_precommit_read_failures_preserve_the_note';
const read=path=>readFileSync(path,'utf8');
function run(suite,target,baseline){
  const prefix='build/up-'+suite+'-'+target;
  const file=resolve(prefix+'.tsv');
  const log=prefix+'.log';
  const exe=suite!=='core'?'build/mdbn_replica':'build/blood_upstream';
  const args=['--test-threads=1'];
  if(suite==='replica'){
    if(baseline)args.push('--exact',...baseline.calls.keys());
    else args.push('--skip',fault);
  }
  if(suite==='faults')args.push('--exact',fault,'--nocapture');
  const fd=openSync(log,'w');
  writeFileSync(file,'');
  const tmp=process.env.MDBASE_TEST_DIR??process.env.TMPDIR;
  const env={...process.env,MDBASE_PLANNER_LOG:file,MDBASE_PLANNER_TARGET:target};
  if(tmp)env.TMPDIR=tmp;
  let r;
  try{r=spawnSync(exe,args,{stdio:['ignore',fd,fd],env});}
  finally{closeSync(fd);}
  if(r.error)throw r.error;
  const text=read(log);
  const result=text.match(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored;/m);
  if(!result||r.status!==0){
    const tail=suite==='faults'?-1:text.indexOf('\nfailures:\n');
    throw Error(log+' ('+(r.signal||r.status)+')\n'+
      (tail>=0?text.slice(tail,tail+2500):text.slice(-2500)));
  }
  const calls=new Map();
  const total=[0,0,0];
  for(const row of read(file).trim().split('\n')){
    const [name,...values]=row.split('\t');
    const counts=values.map(Number);
    assert.equal(counts.length,3,row);
    assert(counts.every(n=>Number.isSafeInteger(n)&&n>=0),row);
    assert(!calls.has(name),'repeated thread name '+name);
    assert(text.includes('test '+name+' ... '+(suite==='faults'?'':'ok')),name+' has no passing test');
    calls.set(name,counts);
    counts.forEach((n,i)=>total[i]+=n);
  }
  const passed=Number(result[1]);
  console.log(suite,target,passed+' passed,',calls.size+' entered the planner,',
    total.reduce((a,b)=>a+b,0)+' calls ('+total[0]+' submit, '+total[1]+' head, '+total[2]+' recovery)');
  if(suite==='faults'){
    assert.equal(passed,1);
    const reads=Number(text.match(/delete before pending commit: (\d+) reads/)?.[1]);
    assert(reads>0);
    assert.equal(calls.size,1);
    assert.deepEqual(calls.get(fault),[2*(reads+1),reads+1,0]);
    console.log(target,'retained original Markdown after all',reads,'pre-commit read failures');
    return;
  }
  assert(calls.size>0&&passed>=calls.size&&total.every(n=>n>0));
  if(baseline){
    assert.equal(passed,suite==='replica'?baseline.calls.size:baseline.passed);
    assert.deepEqual([...calls.keys()].sort(),[...baseline.calls.keys()].sort());
    for(const [name,expected] of baseline.calls)
      assert.deepEqual(calls.get(name),expected,target+' changed the calls from '+name);
  }
  return {passed,calls};
}

const blood=['embedded','wasm','native'];
const selected=process.argv.slice(2);
for(const suite of selected.length?selected:['core','replica']){
  if(suite==='faults'){
    for(const target of ['rust',...blood])run('faults',target);
    continue;
  }
  if(suite==='replica')for(const target of ['rust',...blood])run('faults',target);
  assert(['core','replica'].includes(suite),'expected core or replica');
  const baseline=run(suite,'rust');
  for(const target of blood)run(suite,target,baseline);
}
