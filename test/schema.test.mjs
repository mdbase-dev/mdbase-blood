import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Collection,nativeEngine,wasmEngine} from '../lib/node.mjs';

const file=process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const wasm=await wasmEngine(readFileSync(file+'.wasm'));
const dialect='json-schema-2020-12';
const type=schema=>'---\nkind: mdbase.type\nname: task\nversion: 1\nschema: '+JSON.stringify(schema)+'\n---\n';
const source='---\ntype: task\nqty: 0.3\ntitle: Green\n---\n';
const files=wrapper=>({'mdbase.yaml':'spec_version: "0.3.0"\n','_types/task.md':type(wrapper),'note.md':source});

for (const [backend,engine] of [['native',nativeEngine(file)],['wasm',wasm]]) {
  const check=(schema,instance,entry='')=>engine({op:'schema_check',schema,instance,entry});
  test(backend+' separates invalid type definitions from invalid documents',()=>{
    for(const [wrapper,code] of [[{value:true},'invalid_type'],[{dialect,value:true,ref:'schema.json'},'invalid_type'],
      [{dialect,value:{$ref:'#'}},'schema_ref_cycle'], [{dialect,value:{minimum:'0'}},'invalid_schema'],
      [{dialect,value:{$ref:'https://example.org'}},'schema_ref_forbidden'],[{dialect,ref:'../../out.yaml'},'schema_ref_forbidden']]) {
      const db=new Collection(engine,files(wrapper));
      const reply=db.run({op:'update',path:'note.md',patch:{qty:1}});
      assert.equal(reply.valid,false);
      assert.equal(reply.catalog.diagnostics[0].code,code);
      assert.equal(db.snapshot()['note.md'],source);
    }
    const invalid=check({properties:{n:{type:'whole'}}},{n:1});
    assert.equal(invalid.compiled,false);
    assert.equal(invalid.issues[0].schema_path,'/properties/n/type');
    assert.match(invalid.issues[0].message,/whole/);
    const valid=check({const:{$ref:'just data'}},{$ref:'just data'});
    assert.deepEqual(valid,{compiled:true,valid:true,issues:[]});
  });

  test(backend+' nested refs, declared order, authoring messages and JSON pointers',()=>{
    const schema={$defs:{'a/b~α':{type:'string'}},properties:{
      z:{$ref:'#/$defs/a~1b~0%CE%B1'},'':false,'a/b':{type:'number'},child:{$ref:'#'}
    },required:['z']};
    const result=check(schema,{'a/b':false,'':1,z:2,child:{'a/b':'bad'}});
    assert.equal(result.compiled,true);
    assert.equal(result.valid,false);
    assert.deepEqual(result.issues.map(r=>r.instance_path),['/z','/','/a~1b','/child/z','/child/a~1b']);
    assert.equal(result.issues[0].schema_path,'/$defs/a~1b~0α/type');
    assert.equal(result.issues[0].message,'expected string, found number');
    assert.equal(check({s:[false]},1,'/s/0').issues[0].code,'schema_false');
    assert.equal(check({s:[false]},1,'/s/00').issues[0].code,'schema_ref_unresolved');
    assert.equal(check({if:false,then:{$ref:'#'}},{}).issues[0].code,'schema_ref_cycle');
    assert.equal(check({then:{$ref:'#'}},{}).valid,true);
  });

  test(backend+' external schema locations, exact steps and rejected updates preserve every byte',()=>{
    const db=new Collection(engine,{...files({dialect,ref:'/_types/shapes.yaml#/task'}),
      '_types/shapes.yaml':'task:\n  properties:\n    qty: {type: number, multipleOf: 0.1}\n'});
    const path='note.md';
    assert.equal(db.read(path).valid,true);
    const reply=db.run({op:'update',path,patch:{qty:0.30000000000000004}});
    assert.equal(reply.valid,false);
    assert.match(JSON.stringify(reply.results),/schema_multiple_of/);
    assert.equal(db.snapshot()[path],source);
    assert.equal(check({multipleOf:0.3},9007199254740993n).valid,true);
    assert.equal(check({multipleOf:0.3},9007199254740992n).valid,false);
    const invalid=new Collection(engine,{...db.snapshot(),[path]:source.replace('0.3','0.31')});
    const [violation]=invalid.plan({op:'validate',path}).results[0].issues;
    assert.deepEqual(violation.details,{schema_location:'/task/properties/qty/multipleOf'});
    assert.equal(violation.field,'qty');
    assert.equal(violation.message,'not a multiple of 0.1');
  });
}
