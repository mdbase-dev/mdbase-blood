// Submit complete CAS mutations to Connect at Stage::Submit and both Blood
// backends. Compare committed source bytes, final types and rejection sites.
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const revision=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const put=(path,doc,options={})=>({op:'resource_put',path,doc,...options});
const remove=(path,options={})=>({op:'resource_delete',path,...options});
const batch=operations=>({op:'resource_batch',operations});
const cases=[];
function add(files,ops,resources={}) {
  cases.push({op:'collection',files,resources,operations:[batch(ops)]});
}
const name='mdbase.yaml';
const config='spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n';
const defaults={[name]:config};
const simple='---\nkind: mdbase.type\nname: task\nversion: 1\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n';
const stale={base_revision:revision('other')},absent={must_not_exist:true},same={base_revision:revision(simple)};
const folder='_types',task=folder+'/task.md',other=folder+'/other.md';
const schema='{"type":"object","properties":{"name":{"type":"string"}}}';
const scoped=ref=>simple.replace('value: {type: object}','ref: '+JSON.stringify(ref));
const contract=ref=>'---\nkind: mdbase.contract\ncontract_type: record\nid: demo.note\nversion: 1.0.0\n'+
  'record_schema:\n  dialect: json-schema-2020-12\n  ref: '+JSON.stringify(ref)+'\n---\n';
const record='_contracts/note.md',target='schemas/note.json',current=contract('../'+target);
const lock='mdbase.lock.yaml';
const receipt=JSON.stringify({kind:'mdbase.type-pack-lock',lock_version:1,packs:[
  {id:'demo.pack',version:'1.0.0',digest:revision('pack'),installed_by:'demo.app',resources:[
    {kind:'schema',mode:'managed',source:'schema.json',target,digest:revision(schema)}]}
]});
const managed={[lock]:receipt,[target]:schema};
const project={[record]:current,[target]:schema};
const schemaPut=put(target,schema),contractPut=put(record,current),lockPut=put(lock,receipt);
for(const group of [
  [],[schemaPut],[remove(target)],[contractPut],[schemaPut,contractPut],[contractPut,schemaPut],
  [schemaPut,lockPut],[lockPut,schemaPut],[put(lock,'not a lock'),schemaPut],
  [remove(lock),remove(target)],[remove(target),remove(lock)],[remove(target),remove(record)],
  [remove(record),remove(target)],[remove(record)],[remove(lock)],[remove(target,stale)],
  [put(target,'{"type":"array"}')],[put(target,'broken')],[put(target,'false'),remove(record)],
  [put('schemas/other.json','{}')],[put(task,scoped('../'+target)),schemaPut],
  [put(task,scoped('shape.json')),put('_types/shape.json',schema)],
  [put('_types/shape.json',schema),put(task,scoped('shape.json'))],
  [put('_types/shape.json','false'),put(task,scoped('shape.json'))]
]) {
  for(const resources of [{},managed,project]) add(defaults,group,resources);
}
for(const path of ['',name,task,'mdbase.provisions.yaml','_contracts/bad.md','notes.md','/absolute','../foo',
  '_types/../data.md','_types//data.md','_types/./task.md','.mdbase/data','_types/a\\b', 'very/'.repeat(250)+'long']) {
  add(defaults,[remove(path)]);
  add(defaults,[put(path,simple)]);
}
// Catalog admission checks the spelling. Query execution resolves the
// installed time-zone rules independently.
for(const zone of ['Australia/Melborne','Australia/Melbourne','America/Argentina/Cordoba',
  'Invalid/Unknown','Etc/GMT+7','GMT','a/b','Zone/','Too//Many','Bad/$name']){
  add(defaults,[put(name,config.replace('UTC',zone))]);
}
const renamed=config+'  types_folder: catalogue\n';
for(const parts of [
  [put(name,renamed),put('catalogue/task.md',simple)],
  [put('catalogue/task.md',simple),put(name,renamed)],
  [put(name,renamed),remove(task)],[put(name,renamed),remove(task),put('catalogue/task.md',simple)],
  [put(name,'bad'),remove(task)],[remove(name)],[put(name,config,{base_revision:revision(config)})],
  [put('catalogue/task.md',simple)],[put(name,config,{...absent,...stale})],
  [put(task,simple),remove(task)],[put(task,simple),remove('_types/TASK.md')],
  [put('_types/Café.txt','a'),put('_types/Cafe\u0301.txt','b')],
  [put(task,'broken')],[put(task,'---\na: [\n---\n')],[put(other,simple)],
  [remove(task),put(other,simple)],[put(other,simple),remove(task)],
  [put(task,simple,same)],[put(task,simple,stale)],[put(task,simple,absent)],[remove(task,stale)],
  [put('_contracts/notes.md',simple)],[put('_types/info.txt','hello\n')],[put(task,simple)]
]) {
  for(const resources of [{},{[task]:simple}]) add(defaults,parts,resources);
}

let seed=0x453c9a;
function choose(items){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return items[Math.floor(seed/2**32*items.length)];
}
for(let i=0;i<1536;i++){
  const resources=choose([{}, {[task]:simple}, {[task]:simple,[other]:simple.replace('task','other')},
    {[task]:scoped('shape.json'),'_types/shape.json':schema}]);
  const n=choose([1,1,2,2,3,4]);
  const ops=[];
  for(let j=0;j<n;j++){
    const path=choose([task,task,other,'_types/shape.json','_types/sibling.md','_types/ref.txt',name]);
    const prior=resources[path]??defaults[path];
    const precondition=choose([{}, {}, {}, stale, prior?{base_revision:revision(prior)}:absent]);
    if(choose([true,false,false,false])) {
      ops.push(remove(path,precondition.must_not_exist?{}:precondition));
      continue;
    }
    const doc=path===name?choose([config,config.replace('UTC','Australia/Melbourne'),renamed,'invalid']):
      path.endsWith('.md')?choose([simple,simple.replace('task','other'),simple.replace('task','next'),
        scoped('shape.json'),scoped('absent.json'),'invalid','---\nname: absent\n---\n']):
        choose([schema,'true','false','{}','broken','{"type":"missing"}','line 1\r\nline 2\n']);
    ops.push(put(path,doc,precondition));
  }
  add(defaults,ops,resources);
}

const issues=[],counts={accepted:0,noop:0};
for(let base=0;base<cases.length;base+=64){
  const inputs=cases.slice(base,base+64);
  const oracle=rustBatch(inputs);
  const results=native.batch(inputs);
  assert.deepEqual(await wasm.batch(inputs),results,'native / wasm from '+base);
  for(const [index,{results:[result],changes}] of results.entries()) {
    const req=inputs[index];
    const expected=oracle[index].results[0];
    const error=result.error;
    const actual=result.valid?{valid:true,changes,types:result.catalog.types}:
      {valid:false,error:{code:error.code,reason:error.reason??null,op_index:error.op_index??null}};
    if(!isDeepStrictEqual(actual,expected)) {
      issues.push({index:base+index,req,expected,actual,result});
      continue;
    }
    if(!result.valid) {
      assert.deepEqual(changes,{});
      const reason=error.reason??error.code;
      counts[reason]=(counts[reason]??0)+1;
      continue;
    }
    counts.accepted++;
    if(!Object.keys(changes).length) counts.noop++;
    const ops=req.operations[0].operations;
    assert.equal(result.results.length,ops.length);
    for(const [i,row] of result.results.entries()) {
      const op=ops[i],doc=req.resources[op.path]??req.files[op.path];
      const receipt={op:op.op,path:op.path,changed:Object.hasOwn(changes,op.path)};
      if(doc!==undefined) receipt.previous_revision=revision(doc);
      if(op.doc!==undefined) receipt.revision=revision(op.doc);
      assert.deepEqual(row,receipt);
    }
  }
}
console.log('Resource mutations vs Rust',cases.length,'mismatches',issues.length,JSON.stringify(counts));
if(issues.length) {
  writeFileSync('build/resource-differences.json',JSON.stringify(issues,null,2));
  for(const {index,req,actual,expected} of issues.slice(0,10)){
    console.error(index,req.operations[0].operations.map(op=>op.path).join(' '),JSON.stringify(actual.error??actual.types),JSON.stringify(expected.error??expected.types));
  }
  process.exitCode=1;
}
