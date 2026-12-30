// Selectors cover persisted values even when they cross a list, use an
// index, or escape a slash. Assert both behaviors separately at the places
// where Connect converts a diagnostic path back into a dotted selector.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {residentChecks} from './check-resident.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const resident=residentChecks();
const stages=['head','submit','resurrect'].map(stage=>({stage}));
const config={'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  validation: error\n'};
const mutate=(ops,options)=>({ops:Array.isArray(ops)?ops:[ops],source:'api',
  clock_ms:1767225600000,seed:'00'.repeat(32),...options});
const tests=[];
const add=(label,state,change)=>tests.push({label,request:{op:'record_history',state,mutations:[change]}});
const keys=[
  ['name',v=>({name:v})],
  ['item.name',v=>({item:{name:v}})],
  ['/item/name',v=>({item:{name:v}})],
  ['tags[]',v=>({tags:[v]})],
  ['authors[].name',v=>({authors:[{name:v}]})],
  ['/tags/0',v=>({tags:[v]})],
  ['/key~1id',v=>({'key/id':v})],
];
const draft='Drafts/A.md',other='Drafts/B.md';
const doc=values=>'---\ntype: entry\n'+Object.entries(values).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\nsource\n';
const update=patch=>({op:'update',id:'a',patch});
for(const [field,values] of keys)for(const enforce of ['write','report']){
  for(const scope of ['type','collection','path_glob']){
    const rule={field,scope,enforce,...scope==='path_glob'?{path_glob:'Drafts/**'}:{}};
    const def='---\nkind: mdbase.type\nname: entry\nversion: 1\nmatch: {where: {type: entry}}\n'+
      'schema: {dialect: json-schema-2020-12, value: {type: object}}\ncollection:\n  unique:\n    - '+JSON.stringify(rule)+'\n---\n';
    for(const flags of stages)for(const details of [true,false]){
      const state=value=>({files:{...config,'_types/entry.md':def,[draft]:doc(values(value)),[other]:doc(values('held'))},ids:{a:draft,b:other}});
      const test=(name,op,initial='free',extra={})=>add([field,scope,enforce,name].join(' '),state(initial),
        mutate(op,{...flags,details,...extra}));
      test('unchanged',update({unrelated:1}),'held');
      test('assign',update(values('held')));
      test('off',update(values('held')),'free',{validation:'off'});
      test('null',update(values(null)));
      test('create',{op:'create',id:'c',path:'Drafts/C.md',document:doc(values('held'))});
      test('outside',{op:'create',id:'c',path:'Other/C.md',document:doc(values('held'))});
      test('release',[{op:'delete',id:'b'},update(values('held'))]);
      test('claim',[update(values('one')),{op:'update',id:'b',patch:values('one')}]);
      test('late',[{op:'update',id:'b',patch:{other:1}},update(values('held'))]);
    }
  }
}
const counts={total:0,same:0,blocked:0,recovered:0,report:0,extra_blocks:0,extra_notices:0};
const selectors=new Set(['authors[].name','/tags/0','/key~1id']);
const divergent=new Set(['assign','off','claim','late']);
const compact=reply=>reply.valid?reply:{valid:false,index:reply.index,
  error:{code:reply.error.code,reason:reply.error.details?.reason??null}};
function check({label,request},blood,rust){
  const [field,scope,enforce,name]=label.split(' ');
  const {stage,details}=request.mutations[0];
  const duplicate=divergent.has(name)||name==='create'||(name==='outside'&&scope!=='path_glob');
  const write=duplicate&&enforce==='write';
  const known=write&&selectors.has(field)&&divergent.has(name);
  const reject=write&&stage!=='resurrect';
  const expected={valid:false,index:0,error:{code:'conflict',reason:'duplicate_value'}};
  counts.total++;
  if(reject){
    assert.deepEqual(blood,expected,label);
    counts.blocked++;
  }else{
    assert.equal(blood.valid,true,label);
    const entry=blood.entries[0];
    if(write){
      assert.equal(entry.notes.length,1,label);
      assert.equal(entry.notes[0].code,'duplicate_value',label);
      counts.recovered++;
    }
    if(enforce==='report'&&stage==='submit'&&details){
      const warn=name!=='off'&&(duplicate||name==='unchanged');
      const issues=entry.details.issues.map(x=>x.code);
      assert.deepEqual(issues,warn?['duplicate_value']:[],label);
      counts.report+=+warn;
    }
  }
  if(!known){
    assert.deepEqual(blood,rust,label);
    counts.same++;
    return;
  }
  assert.equal(rust.valid,true,label);
  const record=name==='claim'?'b':'a';
  assert.equal(rust.entries[0].effects.at(-1).id,record,label);
  if(reject){counts.extra_blocks++;return;}
  counts.extra_notices++;
  const expectedNote={id:record,code:'duplicate_value'};
  const amended=structuredClone(rust);
  amended.entries[0].notes=[expectedNote];
  if(details)amended.entries[0].details.issues.push(expectedNote);
  assert.deepEqual(blood,amended,label);
}
for(let i=0;i<tests.length;i+=32){
  const batch=tests.slice(i,i+32),requests=batch.map(t=>t.request);
  const results=native.batch(requests);
  assert.deepEqual(wasm.batch(requests),results);
  resident.add(requests,results);
  const reference=rustBatch(requests.map(req=>({operations:[req]})));
  for(const [j,test] of batch.entries())check(test,compact(results[j]),reference[j].results[0]);
}
console.log('Unique writes and pinned Connect results',counts);
assert.deepEqual(counts,{total:2268,same:2052,blocked:476,recovered:238,report:119,extra_blocks:144,extra_notices:72});
await resident.finish();
