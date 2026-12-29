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
  const [direct,pkg] = engine.batch([{op:'schema_check',...args},{op:'helper',name:'validate_schema',input:args}]);
  assert.equal(direct.valid,false);
  assert.deepEqual(pkg.ok,{valid:true,issues:[]});
});
