import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine,RecordHistory,openHistory,wasmHistories} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(executable+'.wasm');
const engines=[nativeEngine(executable),await wasmEngine(bytes)];
const openers=[s=>openHistory(s,{backend:'native',executable}),await wasmHistories(bytes)];
const hash=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const versions=(...bodies)=>bodies.map(text=>({text,revision:hash(text)}));
const cache=(max_entries=4,max_bytes=512,...texts)=>({max_entries,max_bytes,oldest_first:versions(...texts)});
const path='Notes/Fern.md', id='fern';
const prefix='\ufeff---\r\nname: Leaf\r\n---\r\n';
const seed=(body_cache,body='old')=>({body_cache,files:{[path]:prefix+body},ids:{[id]:path}});
const edit=(body,other={})=>({op:'update',id,body,...other});
const options={clock_ms:1767225600000,stage:'submit',source:'api',details:true};
const change=op=>({...options,ops:[op]});
const initial='☃\r\nsecond\r\nthird\r\nfourth\r\n';
const one=initial.replace('third','THIRD');
const two=initial.replace('☃','snow');
const combined=one.replace('☃','snow');

test('merge an interrupted editor save using only the digest of the observed body',()=>{
  for(const [i,engine] of engines.entries()){
    const history=new RecordHistory(engine,seed(cache(),initial));
    history.submit(edit(one),options);
    assert.deepEqual(history.checkpoint().body_cache,cache(4,512,initial));
    const stale=edit(two,{body_base:hash(initial)});
    const preview=history.preview(stale,options);
    assert.deepEqual(preview.details.base_text_fills,[{op_index:0,text:initial}]);
    assert.deepEqual(history.submit(stale,options),preview);
    assert.equal(preview.status,'merged');
    assert.equal(history.current(id).document,prefix+combined);
    assert.deepEqual(history.checkpoint().body_cache,cache(4,512,initial,one));
    assert.deepEqual(RecordHistory.replay(engines[1-i],history.serialize()).checkpoint(),history.checkpoint());
  }
});
test('reject a malformed window and verify every restored revision',()=>{
  for(const engine of engines){
    for(const invalid of [false,[],{},cache(1,1,'é'),cache(2,9,'a','a'),cache(0),cache(0.5),cache(2,-1),
      {...cache(),unknown:true},{...cache(),oldest_first:[{text:'wrong',revision:hash('right')}]}]){
      assert.throws(()=>new RecordHistory(engine,seed(invalid)),e=>e.cause.error.code==='invalid_request');
    }
  }
});
test('count distinct replaced or deleted bodies, skipping oversized or unchanged text',()=>{
  for(const engine of engines){
    const log=new RecordHistory(engine,seed(cache(2,6)));
    const current=()=>log.checkpoint().body_cache.oldest_first.map(x=>x.text);
    const submit=op=>log.submit(op,options);
    submit({op:'update',id,patch:{color:'green'}});
    assert.deepEqual(current(),[]);
    for(const body of ['é','old','1234567','ok'])submit(edit(body));
    assert.deepEqual(current(),['old','é']);
    submit(edit('☃'));
    assert.deepEqual(current(),['é','ok']);
    submit({op:'delete',id});
    assert.deepEqual(current(),['ok','☃']);
    const off=new RecordHistory(engine,seed(undefined));
    off.submit(edit('new'),options);
    assert.equal(off.checkpoint().body_cache,undefined);
    assert.throws(()=>off.submit(edit('stale',{body_base:hash('old')}),options),
      e=>e.cause.error.details.reason==='body_base_unavailable');
  }
});

for(const [i,name] of ['native','wasm'].entries()){
  test(name+' keeps newly replaced bodies across mutation boundaries and reopens on its peer',async t=>{
    const h=await openers[i](seed(cache(2,100),initial));
    t.after(()=>h.close());
    const result=await h.extend([change(edit(one)),change(edit(two,{body_base:hash(initial)}))]);
    assert.deepEqual(result[1].details.base_text_fills,[{op_index:0,text:initial}]);
    assert.equal((await h.holder(id)).document,prefix+combined);
    const peer=await openers[1-i](await h.checkpoint());
    t.after(()=>peer.close());
    const op={op:'update',id,body_base:hash(one),body_edits:[{start:3,end:9,insert:'2'}]};
    // Connect rejects a range in the context of the edited first line.
    for(const session of [h,peer])await assert.rejects(session.submit(op,options),e=>e.cause.error.details.reason==='body');
    const far={...op,body_edits:[{start:18,end:24,insert:'4'}]};
    assert.deepEqual(await h.submit(far,options),await peer.submit(far,options));
    assert.equal((await h.holder(id)).document,prefix+combined.replace('fourth','4'));
    assert.deepEqual(await peer.checkpoint(),await h.checkpoint());
    assert.deepEqual((await peer.checkpoint()).body_cache,cache(2,100,one,combined));
  });
  test(name+' restores a full cache after preview and repeated eviction in a failed batch',async t=>{
    const original=seed(cache(2,12,'a','bc'));
    const h=await openers[i](original);
    t.after(()=>h.close());
    const before=await h.checkpoint();
    await h.preview(edit('new'),options);
    assert.deepEqual(await h.checkpoint(),before);
    const changes=['dddd','eeee','ffff','gggg','hhhh','a'].map(s=>change(edit(s)));
    await assert.rejects(h.extend([...changes,{ops:[]}]),e=>e.cause.index===changes.length);
    assert.equal(h.version,0);
    assert.deepEqual(await h.checkpoint(),before);
    await h.extend(changes);
    assert.deepEqual((await h.checkpoint()).body_cache,cache(2,12,'gggg','hhhh'));
  });
}
