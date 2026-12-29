// Compare the Rust core's public assess and apply calls with both Blood
// builds. A digest from Rust must authorize the same bytes on either side.
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {rustBatch} from './rust-collection.mjs';
import {packCases} from './pack-cases.mjs';
const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const {cases,apply,digest}=packCases(native);
const bad=digest('wrong review');
const counts={assess:0,apply:0,writes:0,blocked:0,no_op:0,stale:0};
const issues=[];
const packFields=['target_overrides','pack','assessment_digest','applicable','status','lock_action','lock_digest'];
function compare(req,expected,actual,changes){
  const label=req.label;
  function check(k,x,y) {
    if(!isDeepStrictEqual(x,y))issues.push({label,k,actual:x,expected:y});
  }
  check('valid',actual.valid,expected.valid);
  if(!expected.valid || !actual.valid) {
    check('error',actual.error?.code,expected.error?.code);
    check('unchanged',changes,{});
    return;
  }
  for(const k of packFields)check(k,actual[k],expected[k]);
  check('issues',actual.issues.filter(i=>i.severity==='error').map(i=>i.code).sort(),expected.issues.sort());
  check('resources',actual.resources.map(({message,...row})=>row),expected.resources);
  check('changes',changes,expected.changes);
}
async function run(entries) {
  const input=entries.map(({label,...r})=>({...r,op:'collection'}));
  const oracle=rustBatch(input);
  const result=native.batch(input);
  assert.deepEqual(await wasm.batch(input),result,entries[0].label);
  return entries.map((row,i)=>{
    const exp=oracle[i].results[0];
    const {results:[actual],changes}=result[i];
    compare(row,exp,actual,changes);
    return exp;
  });
}
for(let i=0;i<cases.length;i+=12){
  const rows=cases.slice(i,i+12);
  const assessments=await run(rows),apps=[];
  for(const [n,row] of rows.entries()){
    const review=assessments[n];
    counts.assess++;
    if (!review.valid) {counts.blocked++;continue;}
    const [op]=row.operations;
    const add=(label,d)=>apps.push({...row,label:label+' '+row.label,operations:[apply(op,d)]});
    add('apply',review.assessment_digest);
    if (n%3===0) add('stale',bad);
  }
  if(!apps.length)continue;
  for(const applied of await run(apps)){
    counts.apply++;
    if (applied.valid) counts[Object.keys(applied.changes).length?'writes':'no_op']++;
    else counts[applied.error.code==='concurrent_modification'?'stale':'blocked']++;
  }
}
console.log('Pack assessments and applications vs Rust',JSON.stringify(counts),'differences',issues.length);
if(issues.length){
  writeFileSync('build/pack-differences.json',JSON.stringify(issues,null,2));
  const diffs=Object.create(null);
  for(const {k} of issues)diffs[k]=(diffs[k]??0)+1;
  console.error(diffs);
  for(const {label,k,actual,expected} of issues.slice(0,14))console.error(label,k,JSON.stringify(actual)?.slice(0,74),JSON.stringify(expected)?.slice(0,74));
  process.exitCode=1;
}
