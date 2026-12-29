import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {RecordHistory,nativeEngine,wasmEngine} from '../lib/node.mjs';

const dev=process.env.MDBASE_DEV;
const native=nativeEngine(dev?'build/dev':'build/mdbase');
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
const max=1024*1024;
const opts={clock_ms:1767225600000};
const big='😀'.repeat(max/4)+'x';
function rejects(call,path,limit,actual){
  assert.throws(call,err=>{
    const {code,details}=err.cause.error;
    assert.equal(code,'too_large');
    assert.equal(details.path,path);
    assert.equal(details.limit,limit);
    if(actual) assert.equal(details.actual,actual);
    return true;
  });
}
for(const [name,engine] of Object.entries({native,wasm})){
  test(name+' checks decoded bytes and a whole document before planning',()=>{
    const log=new RecordHistory(engine);
    assert.throws(()=>new RecordHistory(engine,undefined,{admission:'none'}),/local/);
    assert.equal(log.checkSource('a.md',big.slice(0,-1)).bytes,max);
    const refusal=log.checkSource('a.md',big);
    assert.equal(refusal.valid,false);
    assert.deepEqual(refusal.error.details,{reason:'record_too_large',path:'a.md',limit:'source_bytes',max,actual:max+1});
    const doc={op:'document',id:'a',new:{path:'a.md',document:big}};
    rejects(()=>log.capture(doc,{...opts,admission:'local',stage:'head'}),'a.md','source_bytes',max+1);
    rejects(()=>log.submit({op:'create',id:'b',path:'b.md',document:'---\nkey: [\n---\n'+big},
      {...opts,stage:'resurrect',policy:'local'}),'b.md','source_bytes');
    const check=log.checkSource('v.base','k: ['+'['.repeat(31)+']'.repeat(32));
    assert.equal(check.error.details.limit,'Depth');
    assert.equal(log.version,0);
  });
  test(name+' refuses the entire batch when one dependent link exceeds the source limit',()=>{
    const state={files:{'A.md':'area\n','B.md':'[[A]]\n'+'x'.repeat(max-6)},ids:{a:'A.md',b:'B.md'}};
    const log=new RecordHistory(engine,state);
    const ops=[{op:'create',id:'c',path:'c.md',body:'ok'},
      {op:'rename',id:'a',from:'A.md',to:'Long.md',update_refs:true}];
    const snapshot=log.checkpoint();
    rejects(()=>log.preview(ops,opts),'B.md','source_bytes',max+3);
    rejects(()=>log.submit(ops,opts),'B.md','source_bytes',max+3);
    assert.equal(log.version,0);
    assert.deepEqual(log.checkpoint(),snapshot);
    const local=new RecordHistory(engine,state,{admission:'local'});
    const r=local.submit(ops,opts);
    assert.equal(local.current('b').document.length,max+3);
    assert.ok(r.effects.some(x=>x.path==='c.md'));
  });
  test(name+' validates generated fields and preserves earlier state when the last mutation fails',()=>{
    const log=new RecordHistory(engine,{files:{'a.md':'first'}},{admission:'local'});
    const update={op:'update',id:'a.md',patch:{title:'🚀'.repeat(16385)}};
    const cmd=ops=>({source:'api',stage:'submit',ops,...opts});
    rejects(()=>log.extend([cmd([{op:'create',id:'b',path:'b.md',body:'hello'}]),cmd([update])]),'a.md','StringBytes',65540);
    assert.equal(log.current('a.md').document,'first');
    assert.equal(log.current('b'),undefined);
    assert.equal(log.version,0);
    const receipt=log.submit({op:'update',id:'a.md',patch:{title:'🚀'.repeat(16384)}},opts);
    assert.equal(receipt.effects[0].path,'a.md');
  });
  test(name+' keeps historic sources and replay outside the new write guard',()=>{
    const local=new RecordHistory(engine,undefined,{admission:'local'});
    const record={id:'a',op:'create',path:'a.md',document:big};
    local.submit(record,opts);
    const archive=local.serialize();
    const synced=RecordHistory.replay(engine,archive);
    assert.equal(synced.current('a').document,big);
    assert.equal(synced.version,1);
    assert.equal(synced.serialize(),archive);
    rejects(()=>synced.submit({...record,id:'c',path:'c.md'},opts),'c.md','source_bytes');
    const past={op:'document',id:'b',new:{path:'b.md',document:big}};
    synced.append(past,{stage:'head'});
    synced.capture({...past,base:past.new,new:{path:'b.md',document:'small'}});
    assert.equal(synced.current('b').document,'small');
    assert.equal(synced.version,3);
    assert.deepEqual(RecordHistory.replay(engine,synced.serialize()).checkpoint(),synced.checkpoint());
  });
}
