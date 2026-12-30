import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeEngine} from '../lib/node.mjs';

const file = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const mod = await WebAssembly.compile(readFileSync(file+'.wasm'));
const engine = nativeEngine(file);
function instantiate() {
  assert.deepEqual(WebAssembly.Module.imports(mod),[]);
  const e = new WebAssembly.Instance(mod).exports;
  assert.equal(e.mdbase_abi(),1);
  assert.equal(e.mdbase_abi(),1);
  function put(input) {
    const bytes = typeof input === 'string' ? Buffer.from(input) : input;
    const ptr = e.alloc(bytes.length);
    assert.ok(ptr>0);
    new Uint8Array(e.memory.buffer,ptr,bytes.length).set(bytes);
    return [ptr,bytes.length];
  }
  function raw(name,input) {
    const packed = e.mdbase_call(...put(name),...put(input));
    const ptr = Number(packed>>32n), size = Number(packed&0xffffffffn);
    assert.ok(ptr>0 && size>0);
    try { return JSON.parse(Buffer.from(e.memory.buffer,ptr,size).toString('utf8')); }
    finally { e.dealloc(ptr,size); }
  }
  return {raw,call:(name,input={})=>raw(name,JSON.stringify(input)),memory:e.memory};
}

test('package helper ABI consumes input, handles invalid encodings and survives errors',()=>{
  const {call,raw} = instantiate();
  const bad = Uint8Array.of(0x80,0xff);
  assert.equal(raw(bad,'{}').error.code,'invalid_utf8');
  assert.equal(raw('info',bad).error.code,'invalid_utf8');
  assert.equal(raw('info','').error.code,'invalid_json');
  assert.equal(raw('info','{a:1}').error.code,'invalid_json');
  assert.equal(raw('','{}').error.code,'unknown_op');
  const info=call('info').ok;
  assert.equal(info.abi,1);
  assert.deepEqual(info.sem,[1,3]);
  assert.equal(new Set(info.ops).size,13);
});

test('large and small package calls reuse memory and agree with native replay',()=>{
  const {call,memory} = instantiate();
  const name = 'validate_schema';
  const large = {schema:{required:Array.from({length:350},(_,i)=>'属性🌱/'+i)},instance:{}};
  const small = {schema:{type:'integer'},instance:'z'};
  const [full,short] = engine.batch([large,small].map(input=>({op:'helper',name,input})));
  assert.equal(full.ok.issues.length,350);
  for (let i=0;i<4;i++) assert.deepEqual(call(name,large),full);
  for (let i=0;i<64;i++) assert.deepEqual(call(name,small),short);
  const before=memory.buffer.byteLength;
  for (let i=0;i<2048;i++) {
    if (!(i%128)) assert.deepEqual(call(name,large),full);
    assert.deepEqual(call(name,small),short);
  }
  assert.ok(memory.buffer.byteLength <= before+256*1024, 'repeated ABI calls must recycle buffers');
});

test('package 0.5.0 compatibility does not change the Core schema profile',()=>{
  const args = {schema:{format:'local-date-time'},instance:'not a date'};
  const [direct,pkg,current,version]=engine.batch([{op:'schema_check',...args},
    {op:'helper',name:'validate_schema',input:args},
    {op:'helper_current',name:'validate_schema',input:args},
    {op:'helper_current',name:'info',input:{}}]);
  assert.deepEqual(version.ok.sem,[1,4]);
  assert.equal(current.ok.valid,false);
  assert.equal(current.ok.issues[0].code,'format_invalid');
  assert.equal(direct.valid,false);
  assert.deepEqual(pkg.ok,{valid:true,issues:[]});
});

test('each helper profile keeps the unknown type severity used by its callers',()=>{
  const input={resources:{},path:'note.md',source:'---\ntype: missing\n---\n'};
  const name='validate_record';
  const [published,current]=engine.batch(['helper','helper_current'].map(op=>({op,name,input})));
  assert.deepEqual(instantiate().call(name,input),published);
  const [issue]=current.ok.issues;
  assert.equal(issue.severity,'warning');
  assert.equal(issue.code,'unknown_type');
  assert.deepEqual(published.ok.issues,[{...issue,severity:'error'}]);
});

test('package checks distinguish parsing from compilation and preserve the spelling of names',()=>{
  const {call} = instantiate();
  const query={types:['Task','tâche','Task'],where:'notDeclared(4)'};
  assert.deepEqual(call('check_query',{query}).ok,{valid:true,types:query.types});
  const rejected=call('check_query',{query,resources:{}}).error;
  assert.equal(rejected.code,'invalid_query');
  assert.equal(rejected.location,'where');
  assert.match(rejected.message,/undeclared function/);
  assert.equal(call('check_query',{query:{order_by:['a']}}).error.location,'order_by[0]');
  assert.equal(call('check_query',{query:{types:['unknown']},resources:{}}).ok.valid,true);
  assert.equal(call('check_query',{query:{group_by:[{field:'file.path'}]},resources:{}}).ok.valid,true);
  assert.equal(call('check_query',{query:{select:['name','file.name']},resources:{}}).error.location,'select[1]');
});

test('a multi-pack review returns one lock with the initial guard and binds the whole inventory',async()=>{
  const {createHash}=await import('node:crypto');
  const hash=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
  const {call}=instantiate();
  const application_id='dev.example.app';
  const packs=['first','second'].map(name=>{
    const doc='---\nkind: mdbase.type\nname: '+name+'\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
    const manifest=JSON.stringify({kind:'mdbase.type-pack',id:'example.'+name,version:'1.0.0',
      resources:[{kind:'type',mode:'managed',source:'a.md',target:'_types/'+name+'.md',digest:hash(doc)}]});
    const provision={manifest,sources:{'a.md':doc}};
    assert.equal(call('load_pack',provision).ok.resources[0].document,doc);
    return {provision,options:{installed_by:application_id}};
  });
  const setup={application_id,declaration_digest:hash('app'),provisions:{type_packs:packs}};
  const input={setup,resources:[]};
  const review=call('assess_collection_resources',input).ok;
  assert.equal(review.applicable,true);
  const apply=changes=>call('apply_collection_resources',{...input,expected_digest:review.assessment_digest,...changes});
  const {ops,assessment}=apply().ok;
  assert.deepEqual(assessment,review);
  assert.deepEqual(ops.map(x=>x.path),['_types/first.md','mdbase.lock.yaml','_types/second.md']);
  assert.ok(ops.every(x=>x.mustNotExist && !('baseRevision' in x)));
  assert.equal(call('parse_lock',{source:ops[1].doc}).ok.packs.length,2);
  const resources=ops.map(({path,doc})=>({path,source:doc}));
  assert.equal(apply({resources:[{path:'a.md',source:'unrelated'}]}).error.code,'concurrent_modification');
  assert.equal(apply({resources}).error.code,'concurrent_modification');
  const current=call('assess_collection_resources',{setup,resources}).ok;
  assert.deepEqual(apply({resources,expected_digest:current.assessment_digest}).ok.ops,[]);
  const pack={...packs[0].provision,resources:{},options:packs[0].options};
  const expected_digest=call('assess_type_pack',pack).ok.assessment_digest;
  const applied=call('apply_type_pack',{...pack,expected_digest}).ok;
  assert.equal(applied.writes.length,2);
  assert.deepEqual(applied.deletes,[]);
  assert.equal(call('apply_type_pack',{...pack,expected_digest,resources:{'_types/first.md':'edited'}}).error.code,'concurrent_modification');
});
