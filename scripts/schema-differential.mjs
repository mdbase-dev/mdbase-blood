// Compare the actual Connect JSON Schema compiler and validator separately
// from record loading. Order and both RFC 6901 paths are part of the check.
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {rustBatch} from './rust-collection.mjs';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';

const file = process.argv.includes('--dev') ? 'build/dev' : 'build/mdbase';
const native = nativeEngine(file);
const wasm = await wasmEngine(readFileSync(file+'.wasm'));
const requests = [];
function add(schema,instance=null,entry='') {
  requests.push({op:'schema_check',schema,instance,entry});
}

for (const key of ['$ref','$defs','definitions','type','enum','minimum','maximum','exclusiveMinimum',
  'exclusiveMaximum','multipleOf','minLength','maxLength','pattern','format','minItems','maxItems',
  'uniqueItems','prefixItems','items','required','minProperties','maxProperties','properties',
  'patternProperties','additionalProperties','allOf','anyOf','oneOf','not','if','then','else']) {
  for(const value of [true,false,0,1,-1,0.1,'',null,[],[true],['number'],['x',1],{}, {a:false},{a:1}]) {
    add({[key]:value},{a:2});
  }
}
for(const s of [false,true,null,[],'',0,{}, {pattern:'['},{pattern:'^(?=x)'},{patternProperties:{'[':1}},
  {$ref:'#'}, {$ref:'#/missing'}, {$defs:{a:{$ref:'#/$defs/b'},b:{$ref:'#/$defs/a'}}},
  {allOf:[{anyOf:[{not:{$ref:'#'}}]}]}, {items:{$ref:'#'}}, {if:true,else:{$ref:'#'}},
  {unevaluatedProperties:false,dependentRequired:{a:['b']},contains:false,propertyNames:false},
  {const:{$ref:'missing'},examples:[{pattern:'['}]}, {type:'bogus',items:2,required:[false],allOf:[0]},
  {properties:{a:false},patternProperties:{'^a':false},additionalProperties:false},
  {$ref:'#/choice',choice:false,enum:[],const:4}, {if:{type:'number'},then:false,else:false}]) {
  for (const v of [null,0,['x',0,[]],{a:'z',z:true}]) add(s,v);
}
for (const ref of ['#','##','#x','#x/ok','#/a','#/a/0','#/a/00','#/a/01','#/a/1','#/a/-','#/a/1/a',
  '#/a/1//~0~1','#/β','#/%CE%B2','#%2f%ce%b2','#/%00','#/%C3','#/%2','#/%ZZ','#/a~1b','#/~01',
  '#/%7E01','#/','#/[]','#/%252F','./file.yml#','urn:example','#unknown','HTTP://example','https://example']) {
  const schema={$ref:ref,'':false,β:false, '~1':false,'[]':false,'%2F':false,'a/b':false,
    a:[false,{'':{'~/':false}}]};
  add(schema,1);
  add({a:schema},false,'/a');
}
for (const entry of ['','/','/a/0','/a/01','/a/1','/a/1/child','a','/x~1y','/x~0y','/unknown']) {
  add({a:[false,{child:{$ref:'#/x~1y'}}],'':true,'x/y':{type:'string'},'x~y':false},17,entry);
}
const numbers = [
  -9223372036854775808n,-9007199254740993n,-34,-2.5,-1.5,-1,-0.3,-0.01,-1e-12,0,1e-300,1e-30,
  1e-16,1e-15,1e-12,1e-7,0.001,0.01,0.05,0.07,0.1,0.15,0.2,0.3,0.30000000000000004,0.4,
  0.5,0.75,1,1.0000000000000002,1.25,1.5,2,3,7,10,12,15,28,35,99.99,100,1000,9876543210,
  9007199254740991,9007199254740992n,9007199254740993n,9223372036854775807n,
];
for (const x of numbers) {
  for (const m of numbers.filter(v=>v>0)) add({multipleOf:m},x);
  for (const m of [-9007199254740993n,-1.25,0,0.1,1.5,9007199254740992n,9223372036854775807n]) {
    add({minimum:m,maximum:m,exclusiveMaximum:m,exclusiveMinimum:m,enum:[m],const:m},x);
  }
}
for (const format of ['date','time','date-time','local-date-time','date-time-local','uuid','email']) {
  for (const v of ['','not a date','2026-02-29','2000-02-29','0000-01-01','2019-01-01T12:00',
    '12:34:56','12:34:56Z','12:34:60Z','23:59:60Z','23:59:60+01:00','00:59:60+01:00',
    '2019-01-01T12:00:00','2019-01-01T12:00:00Z','2019-01-01t12:00:00z',
    '2000-12-31T23:59:60Z','2000-12-31 23:59:59.123456789012Z','2000-01-01T00:00:00.5+23:59']) {
    add({format},v);
  }
}
const tree = {type:'object',required:['name'],properties:{children:{type:'array',items:{$ref:'#'}},name:{type:'string'}}};
for (let depth=0; depth<14; depth++) {
  let node={name:42};
  for (let i=0;i<depth;i++) node={name:'ok',children:[node,{name:'ok'}]};
  add(tree,node);
}
let seed=0x74c98431;
function pick(xs) {
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return xs[Math.floor(seed*xs.length/2**32)];
}
const keys=['a','b','1x','~y','/','', '[]','🌑','déjà'];
const patterns=['^a','z$','^.{0,2}$','a|b','^/','^~','^\\p{L}+$','\\d+','é'];
const atom=()=>pick([false,true,{}, {type:pick(['object','integer','null','boolean','array','number',['null','string']])},
  {minimum:0,maximum:3,multipleOf:0.1},{pattern:pick(patterns),minLength:2,maxLength:4},
  {required:[pick(keys)],maxProperties:2}, {const:pick(numbers)}, {enum:[true,0,null,{}]}]);
function schema(depth) {
  if (depth===0) return atom();
  const sub=()=>schema(depth-1);
  return pick([
    ()=>({[pick(['allOf','oneOf','anyOf'])]:[sub(),sub(),atom()]}),
    ()=>({not:sub(),if:atom(),then:sub(),else:sub()}),
    ()=>({minItems:2,maxItems:4,uniqueItems:true,items:sub(),prefixItems:[sub(),atom()]}),
    ()=>({properties:{[pick(keys)]:sub(),[pick(keys)]:sub()},required:[pick(keys),pick(keys)],
      additionalProperties:sub(),minProperties:3,patternProperties:{[pick(patterns)]:atom()}}),
    ()=>({$defs:{a:sub()},$ref:'#/$defs/a',allOf:[atom(),sub()]}),
    ()=>({type:'object',properties:{a:sub(),b:sub()},required:['b',pick(keys)],
      allOf:[{properties:{[pick(keys)]:atom()},additionalProperties:false}]}),
  ])();
}
const value=()=>pick([true,false,null,{},[1,2],'😀','a/b','abb','',[1,1],pick(numbers),{a:2,'':false}]);
for(let i=0;i<2048;i++) {
  const obj={a:value(),b:value(),[pick(keys)]:value(),[pick(keys)]:value()};
  const v=pick([value(),obj,obj,[value(),obj,0,0],[null,null,1]]);
  add(schema(1+i%3),v);
}

let mismatches=0,failed=0,rejected=0;
const examples=[];
for (let i=0;i<requests.length;i+=256) {
  const batch=requests.slice(i,i+256);
  const operations=batch.map(({op,schema,instance,entry})=>({
    op,entry,schema_source:stringify(schema),instance_source:stringify(instance)
  }));
  const [ref]=rustBatch([{op:'collection',files:{},operations}]);
  assert.equal(ref.results.length,batch.length);
  const got=native.batch(batch);
  assert.deepEqual(wasm.batch(batch),got);
  for (const [index,want] of ref.results.entries()) {
    if (!want.compiled) failed++;
    else if (!want.valid) rejected++;
    // The two regex parsers have their own syntax failure messages.
    for (const value of [got[index],want]) for(const issue of value.issues) {
      if(issue.code==='invalid_pattern') {
        assert.ok(issue.message);
        delete issue.message;
      }
    }
    if (!isDeepStrictEqual(got[index],want)) {
      mismatches++;
      if (examples.length<64) examples.push({index:i+index,input:batch[index],want,got:got[index]});
    }
  }
}
console.log('Schema compiler + validator (Connect/native/WASM): '+(requests.length-mismatches)+'/'+requests.length+
  ' exact, '+failed+' compile errors, '+rejected+' invalid instances, '+(requests.length-failed-rejected)+' valid');
writeFileSync('build/schema-diffs.json',stringify(examples,2)+'\n');
if (mismatches) throw new Error(mismatches+' schema differences, see build/schema-diffs.json');

// Exercise the catalogue and the Markdown validation path. This catches
// locations relative to external schemas, which a direct check can't see.
const cases=[];
const inline=value=>({dialect:'json-schema-2020-12',value});
function record(schema,extra={},fields={qty:0.30000000000000004,title:'Missing'}) {
  const files={'mdbase.yaml':'spec_version: "0.3.0"\n',
    '_types/task.md':'---\nkind: mdbase.type\nname: task\nversion: 1\nschema: '+stringify(schema)+'\n---\n',
    'note.md':'---\n'+stringify({type:'task',...fields})+'\n---\nBody\n',...extra};
  cases.push({op:'collection',files,operations:[{op:'catalog_issues'},{op:'validate',path:'note.md'}]});
}
for(const bad of [null,[],false,{}, {value:{}},{dialect:'wrong',value:{}},
  {...inline({}),ref:'x'}, {dialect:'json-schema-2020-12',ref:false}]) record(bad);
for (const node of [false,true,null,1,[],{type:'integer'},{type:'bad'},{enum:[]},{allOf:[]},
  {type:'object',required:['x','y']}, {properties:{'':false,'qty':{multipleOf:0.1}},additionalProperties:false,required:['']},
  {$ref:'#'},{$ref:'missing'},{$ref:'HTTPS://example'},{pattern:'['},{minLength:0.5},
  {properties:{title:{type:'string',format:'uuid'}}},
  {allOf:[{properties:{title:{pattern:'^ok'}}},{properties:{qty:false}}]},
  {properties:{a:{allOf:[{$ref:'#/properties/a'}]}}}, {const:{$ref:'unresolved'}},tree]) {
  record(inline(node));
}
const doc={external:{type:'number'},task:{properties:{title:{$ref:'#/external'},qty:{multipleOf:0.1}}},
  standalone:{$defs:{t:{type:'integer'}},properties:{title:{$ref:'#/$defs/t'}}},
  'a/~':false,'':{type:'string'}, array:[{type:'number'}]};
for(const ref of ['schema.json','schema.yaml','./schema.json','/_types/schema.json','../_types/schema.json',
  'missing.json','../../escape.json','https://example.com','schema-bad.yaml','schema-bad.json']) {
  for(const entry of ['','#','#/task','#/standalone','#/a~1~0','#/','#/array/0','#/unknown']) {
    record({dialect:'json-schema-2020-12',ref:ref+entry},{
      '_types/schema.json':stringify(doc), '_types/schema.yaml':stringify(doc),
      '_types/schema-bad.yaml':'[broken', '_types/schema-bad.json':'[broken'});
  }
}
for(let i=0;i<256;i++) record(inline(schema(i%3+1)),{}, {a:value(),b:value(),[pick(keys)]:value()});
const compare=caseRef=>({
  catalog:caseRef.results[0].diagnostics.map(({message,...rest})=>rest),
  issues:caseRef.results[1].issues.map(item=>{
    if (item.code!=='unknown_type') return item;
    const {message,...rest}=item;
    return rest;
  }),
  valid:caseRef.results[1].valid
});
const catalogDiffs=[];
for(let i=0;i<cases.length;i+=64) {
  const inputs=cases.slice(i,i+64);
  const expected=rustBatch(inputs);
  const requests=inputs.map(req=>({...req,operations:[{op:'describe'},req.operations[1]]}));
  const blood=native.batch(requests);
  assert.deepEqual(wasm.batch(requests),blood);
  for(const [j,r] of blood.entries()) {
    const got=compare(r),want=compare(expected[j]);
    if(!isDeepStrictEqual(got,want)) catalogDiffs.push({index:i+j,input:inputs[j],want,got});
  }
}
writeFileSync('build/schema-catalog-diffs.json',stringify(catalogDiffs.slice(0,64),2)+'\n');
console.log('Typed Markdown catalogue and record cases: '+(cases.length-catalogDiffs.length)+'/'+cases.length);
if(catalogDiffs.length) throw Error('See build/schema-catalog-diffs.json');
