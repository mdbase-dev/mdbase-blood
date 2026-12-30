// A two-record specification independent of the planner. Compare sets of
// conflicting *pairs* per covered value before and after a single edit.
// Enumeration covers type and scope entry, exit and retention together.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {residentChecks} from './check-resident.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const sessions=residentChecks();
const states=[];
for(const typed of [true,false])for(const inside of [true,false]){
  for(const tags of [[],['day'],['night',null,'night'],['day','night']]){
    const document='---\n'+(typed?'type: entry\n':'')+'tags: '+JSON.stringify(tags)+'\n---\n';
    states.push({typed,inside,document,tags});
  }
}
function conflicts(rule,left,right) {
  if(rule==='type'&&!(left.typed&&right.typed))return new Set();
  if(rule==='path_glob'&&!(left.inside&&right.inside))return new Set();
  if(!left.typed&&!right.typed)return new Set();
  return new Set(left.tags.filter(v=>v!==null&&right.tags.includes(v)));
}
function file(row,letter){
  return {path:(row.inside?'Here/':'Else/')+letter+'.md',document:row.document};
}
function fixture(rule,old,next,other){
  const previous=conflicts(rule,old,other);
  const reject=[...conflicts(rule,next,other)].some(value=>!previous.has(value));
  const before=file(old,'A'),after=file(next,'A'),b=file(other,'B');
  const unique={field:'tags[]',scope:rule,enforce:'write',...rule==='path_glob'?{path_glob:'Here/**'}:{}};
  const type='---\nkind: mdbase.type\nname: entry\nversion: 1\nmatch: {where: {type: entry}}\n'+
    'schema: {dialect: json-schema-2020-12, value: {type: object}}\n'+
    'collection:\n  unique:\n    - '+JSON.stringify(unique)+'\n---\n';
  const files={'mdbase.yaml':'spec_version: "0.3.0"\n','_types/entry.md':type,
    [before.path]:before.document,[b.path]:b.document};
  const ids={a:before.path,b:b.path};
  const op={op:'document',id:'a',base:before,new:after};
  const mutation={source:'api',stage:'submit',validation:'off',clock_ms:1767225600000,ops:[op]};
  return {request:{op:'record_history',state:{files,ids},mutations:[mutation]},reject,after,b};
}
let total=0,block=0;
for(const rule of ['type','collection','path_glob']){
  let blocked=0,attempted=0;
  for(const old of states)for(const next of states){
    const fixtures=states.map(other=>fixture(rule,old,next,other));
    const requests=fixtures.map(f=>f.request);
    const replies=native.batch(requests);
    assert.deepEqual(wasm.batch(requests),replies);
    sessions.add(requests,replies);
    for(const [i,reply] of replies.entries()){
      const {reject,after,b}=fixtures[i];
      attempted++;
      assert.equal(reply.valid,!reject,JSON.stringify({rule,old,next,other:states[i],error:reply.error}));
      if(reject){
        blocked++;
        assert.equal(reply.error.details.reason,'duplicate_value');
        assert.equal(reply.state,undefined);
      }else{
        assert.deepEqual(reply.state.ids,{a:after.path,b:b.path});
        assert.equal(reply.state.files[b.path],b.document);
        assert.equal(reply.state.files[after.path],after.document);
      }
    }
  }
  console.log('Covered values',rule,{attempted,blocked});
  total+=attempted;block+=blocked;
}
assert.equal(total,12288);
assert.equal(block,1439);
console.log('Paired uniqueness check',{total,block});
await sessions.finish();
