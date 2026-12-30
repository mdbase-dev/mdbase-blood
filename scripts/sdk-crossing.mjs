// The SDK includes the observed field and explicitly requests conflict rejection.
// Preserve the planner's result even when an in-memory test double overwrites it.
import assert from 'node:assert/strict';
import {rustBatch} from './rust-collection.mjs';
import {loadEngine} from '../lib/node.mjs';
const state={files:{'one.md':'---\nname: Second\n---\nBody'},ids:{id:'one.md'}};
const op={op:'update',id:'id',patch:{name:'First'},base:[{key:'name',observed:'Original'}],require_live:true};
const req={op:'record_history',state,mutations:[{source:'api',stage:'submit',ops:[op],conflict_mode:'reject',clock_ms:1767225600000,seed:'00'.repeat(32),details:true}]};
const expected=rustBatch([{operations:[req]}])[0].results[0];
const decision=result=>[result.valid,result.index,result.error?.code,result.error?.reason??result.error?.details?.reason];
assert.deepEqual(decision(expected),[false,0,'conflict','field']);
const definitions=[
  ['task','kind: mdbase.type\nname: task',false],
  ['note','name: old',false],
  ['task','kind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}',true],
].map(([type,definition,valid])=>{
  const put={op:'resource_put',path:'_types/'+type+'.md',document:'---\n'+definition+'\n---\n',must_not_exist:true};
  const input={...req,state:{files:{},ids:{}},mutations:[{...req.mutations[0],ops:[put]}]};
  const reference=rustBatch([{operations:[input]}])[0].results[0];
  assert.equal(reference.valid,valid);
  if(!valid)assert.equal(reference.error.code,'invalid_record');
  return {input,reference};
});
for(const name of ['wasm','native']){
  const engine=await loadEngine(name);
  assert.deepEqual(decision(engine(req)),decision(expected));
  for(const {input,reference} of definitions){
    const result=engine(input);
    assert.equal(result.valid,reference.valid);
    if(!result.valid)assert.deepEqual(decision(result),decision(reference));
  }
}
console.log('Rust, Wasm and native Blood refused the stale Editor patch at field name and agreed on 3 type definitions.');
