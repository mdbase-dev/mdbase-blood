// Compare the actual Connect JSON Schema compiler and validator separately
// from record loading. Order and both RFC 6901 paths are part of the check.
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {rustBatch} from './rust-collection.mjs';
import {requests,tree,schema,value,pick,keys} from './schema-cases.mjs';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';

const file = process.argv.includes('--dev') ? 'build/dev' : 'build/mdbase';
const native = nativeEngine(file);
const wasm = await wasmEngine(readFileSync(file+'.wasm'));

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
