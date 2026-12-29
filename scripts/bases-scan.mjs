// Exercise both read strategies against Connect's explicit whole-view witness.
// The view itself is in both record sets. It can pass a negative filter.
import {readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,parse,stringify} from '../lib/node.mjs';
const bin=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(bin),wasm=await wasmEngine(readFileSync(bin+'.wasm'));
const resources=['_types/base.md','_contracts/base.md'].map(path=>({path,source:readFileSync('examples/bases/'+path,'utf8')}));
const config='spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, base]\n';
const path='Views/Scan.base';
const make=(path,source,captured_tags=[])=>({path,source,id:path,captured_tags});
let seed=0xc1aef17;
const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/2**32);};
const pick=xs=>xs[random(xs.length)];
const days=['2026-06-02','2026-06-09','2026-06-10','2026-06-11','2026-06-17','2026-06-18','2024-02-29'];
const values=[undefined,null,true,false,0,1,1.5,0.3,-19,'','open','done','東京','0','false','a.b',[],{},
    [false],['open','done'],{who:1},[[true]],...days,'2023-02-29','2021-01-01T00:00:00Z','0001-01-01','9999-12-31'];
const hints=[{},{p:'date'},{p:'datetime'},{p:'checkbox'},{p:'link'}];
const checks=['p.isEmpty()','!p.isEmpty()','p == "open"','note["p"] != "false"','note.p == ""','p.isTruthy()',
  'p == 0','p == false','p != true','p != null','file.hasProperty("p")','note[key] == "open"',
  'file.hasTag("work")','file.hasTag("#work/book")','file.hasTag("")','file.hasTag("#")','file.hasTag("#x/y")',
  'file.hasTag("work","travel")','file.hasTag("##task")','note.p.length == 1','p.isEmpty() && false',
  'false && p.isEmpty()','true || p.isEmpty()','p.isEmpty() || true','!(p == "open") == false',
  'false','true','(p == "open" || file.hasTag("work")) && status == "open"',
  'formula.first','file.name == "Note"','file.inFolder("Notes")','date(p) == today()',
  'date(p) < today() - "1 day"','date(p) > today() + "7 days"',
  'date(p).format("YYYY-MM-DD") <= today().format("YYYY-MM-DD")',
  'date(p) >= today() - "7d"', 'date(p).format("YYYY-MM-DD") == (today() + "1d").format("YYYY-MM-DD")'];
const display=['file.name','file.path','file.tags','file.size','note.title','note.p','note.extra','formula.name','file.mtime'];
const totals={views:0,matched:0,refused:0,accepted:0,windows:0,orderedRefusals:0,earliestDiffers:0,tested:0,projected:0,skipped:0,differences:0};
const failures=[];
function note(value,i){
  const tags=pick([[],['work/book','task'],['travel'],['work'],['x/y/z','task']]);
  const raw={p:value,key:'p',title:'Note '+i,extra:'visible',rank:random(3),status:random(2)?'open':'done',
    tags,ignored:{n:11},readers:['joe','sarah'],spare:'zero',other:'untouched'};
  const source='---\n'+Object.entries(raw).filter(([,v])=>v!==undefined).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\nBody.\n';
  return make('Notes/'+i+'.md',source,tags.map(t=>'#'+t));
}
function job(filter,p,property_types,n){
  const order=Array.from(new Set(['file.name',pick(display),pick(display),pick(display)]));
  const source='formulas:\n  first: note.p.isEmpty() == false\n  name: note.title\nviews:\n  - type: table\n'+
    '    filters: '+JSON.stringify(filter)+'\n    order: '+JSON.stringify(order)+'\n'+
    (random(3)?'    sort: [{property: rank, direction: DESC}]\n':'')+
    (random(3)?'':'    groupBy: {property: status, direction: ASC}\n');
  const records=Array.from({length:n},(_,i)=>note(i?pick(values):p,i));
  records.push(make(path,source));
  const ref={op:'bases_view',source,path,index:0,resources,property_types,records};
  const files={'mdbase.yaml':config,...Object.fromEntries([...resources,...records].map(r=>[r.path,r.source]))};
  const action={op:'execute_base',path,index:0,property_types,now_ms:1781075828070,timezone:'UTC'};
  if(random(2))action.window={offset:0,limit:16};
  const full={op:'collection',files,operations:[action]};
  const scan={op:'collection',files,operations:[{...action,candidate_scan:true,'x-blood-scan':true}]};
  return {full,scan,ref,filter,p,property_types};
}
function reference(inputs){
  const child=spawnSync('build/mdbase-oracle',[],{input:inputs.map(r=>stringify(r)).join('\n')+'\n',maxBuffer:32<<20});
  if(child.error)throw child.error;
  assert.equal(child.status,0,child.stderr.toString());
  const results=parse(child.stdout.toString());
  assert.equal(results.rejected,0);
  return results.results;
}
// The bounded witness evaluates every display cell in input order.
// A window evaluates semantic keys first and then displays in sorted
// order. If several rows fail, these can encounter different errors.
// Derive the window's first refusal from the Rust order itself.
function windowReferences(jobs){
  const expected=reference(jobs.map(j=>j.ref));
  const refused=jobs.map((job,i)=>[job,i]).filter(([job,i])=>job.full.operations[0].window&&expected[i].refusal);
  if(!refused.length)return expected;
  const semantic=reference(refused.map(([{ref}])=>({...ref,
    source:ref.source.replace(/    order: .*\n/,'    order: [file.name]\n')})));
  const display=[];
  function update(i,outcome){
    assert.ok(outcome.refusal);
    totals.orderedRefusals++;
    if(!isDeepStrictEqual(expected[i],outcome))totals.earliestDiffers++;
    expected[i]=outcome;
  }
  for(const [j,[{ref},i]] of refused.entries()){
    if(semantic[j].refusal){update(i,semantic[j]);continue;}
    const records=semantic[j].value.rows.map(({id})=>ref.records.find(r=>r.id===id));
    display.push([{...ref,records},i]);
  }
  if(display.length){
    const ordered=reference(display.map(([job])=>job));
    for(const [j,[,i]] of display.entries())update(i,ordered[j]);
  }
  return expected;
}
function compare(jobs){
  const batches=jobs.flatMap(j=>[j.full,j.scan]);
  const actual=native.batch(batches);
  assert.deepEqual(wasm.batch(batches),actual);
  const expected=windowReferences(jobs);
  for(const [i,job] of jobs.entries()){
    const plain=actual[2*i].results[0],row=actual[2*i+1].results[0];
    const ref=expected[i],valid=!!row.valid;
    totals.views++;
    if(valid){
      for(const k of ['tested','projected','skipped'])totals[k]+=row['x-blood-scan'][k];
      delete row['x-blood-scan'];
      totals.matched+=row.matched;
      totals.accepted++;
      if(row.window)totals.windows++;
    }else totals.refused++;
    const rust=ref.value?{rows:ref.value.rows.map(({id,cells})=>({id,cells})),groups:ref.value.groups}:ref;
    const got=valid?{rows:row.rows.map(({path:id,cells})=>({id,cells})),groups:row.groups}:
      {refusal:row.error.code,detail:row.error.detail};
    if(!isDeepStrictEqual(plain,row)||!isDeepStrictEqual(got,rust)){
      totals.differences++;
      if(failures.length<32)failures.push({job,plain,got,rust,scanAgrees:isDeepStrictEqual(plain,row)});
    }
  }
}
const jobs=[];
for(const filter of checks)for(const value of values)for(const hint of [{},pick(hints.slice(1))]){
  jobs.push(job(filter,value,hint,1));
}
for(let i=0;i<1536;i++){
  const clause=pick(checks);
  const filter=random(2)?'('+clause+') '+pick(['&&','||'])+' ('+pick(checks)+')':'!('+clause+')';
  jobs.push(job(filter,pick(values),pick(hints),1+random(4)));
}
if(process.argv.includes('--sample'))jobs.length=96;
for(let i=0;i<jobs.length;i+=64)compare(jobs.slice(i,i+64));
console.log('Both Blood view strategies and backends vs Connect',JSON.stringify(totals));
if(totals.differences){
  writeFileSync('build/bases-scan-diffs.json',JSON.stringify(failures,null,2));
  for(const f of failures.slice(0,6))console.log(f.job.filter,f.job.p,f.job.property_types,f.scanAgrees,JSON.stringify(f.got).slice(0,100),JSON.stringify(f.rust).slice(0,120));
}
assert.equal(totals.differences,0);
