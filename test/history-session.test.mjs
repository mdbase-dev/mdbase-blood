import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openHistory,wasmHistories,RecordHistory,parse,wasmEngine} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(executable+'.wasm');
const openers={
  native:(state,opts)=>openHistory(state,{...opts,backend:'native',executable}),
  wasm:await wasmHistories(bytes)
};
const engine=await wasmEngine(bytes);
const opts={clock_ms:1767225600000};
const example=key=>parse(readFileSync('examples/'+key+'.json','utf8'));
const planner=example('planner');
const files=example('files');
const create=(id,path)=>({op:'create',id,path,body:'new\n'});
const patch=(id,status)=>({op:'update',id,patch:{status}});
const submit=(...ops)=>({source:'api',stage:'submit',ops,...opts,details:true});
const rename=(id,from,to)=>({op:'rename',id,from,to,update_refs:true});
const error=code=>e=>e.cause?.error.code===code;

for(const [name,open] of Object.entries(openers)){
  test(name+' retains typed edits and updates query results without committing previews',async t=>{
    const h=await open(planner.state);
    t.after(()=>h.close());
    const expected=new RecordHistory(engine,planner.state);
    for(const [version,mutation] of planner.mutations.entries()){
      const {ops,...options}=mutation;
      const q={select:['status','priority','title'],where:'type == "task"'};
      const before=await h.query(q);
      const state=await h.checkpoint();
      const preview=await h.preview(ops,options);
      assert.equal(h.version,version);
      assert.deepEqual(await h.query(q),before);
      assert.deepEqual(await h.checkpoint(),state);
      const receipt=expected.append(ops,options);
      assert.deepEqual(receipt,preview);
      assert.deepEqual(await h.append(ops,{...options,ifVersion:version}),receipt);
      assert.equal(h.version,version+1);
      assert.deepEqual(await h.checkpoint(),expected.checkpoint());
      assert.deepEqual(await h.query(q),expected.collection().query(q));
      assert.deepEqual(await h.holder('walk'),expected.current('walk'));
      assert.deepEqual(await h.read('Weekend.md'),expected.collection().read('Weekend.md'));
    }
    assert.deepEqual(await h.lookup('TRIPS/WALK.md'),expected.current('walk'));
    const current=await h.checkpoint();
    const plan=await h.plan({op:'delete',path:'Weekend.md'});
    assert.equal(plan.valid,true);
    assert.deepEqual(await h.checkpoint(),current);
  });
  test(name+' rolls back a reused path, alias, catalog and deleted holder',async t=>{
    const state={files:{'A.md':'a','B.md':'[[A]]'},ids:{a:'A.md',b:'B.md'}};
    const history=await open(state);
    t.after(()=>history.close());
    const before=await history.checkpoint();
    const original=await history.query();
    const edits=[submit(rename('a','A.md','C.md')),submit(create('second','A.md')),
      submit({op:'delete',id:'b'}),submit(create('replacement','B.md')),
      submit({op:'resource_put',path:'mdbase.yaml',document:'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n'}),
      submit(patch('second','updated'))];
    await assert.rejects(history.extend([...edits,submit(create('taken','C.md'))]),e=>
      e.cause.index===edits.length && e.cause.error.details.reason==='path_taken');
    assert.equal(history.version,0);
    assert.deepEqual(await history.checkpoint(),before);
    assert.deepEqual(await history.query(),original);
    assert.equal(await history.holder('second'),undefined);
    assert.equal(await history.deleted('b'),undefined);
    await history.extend(edits);
    assert.equal((await history.lookup('a.md')).id,'second');
    assert.equal((await history.holder('a')).path,'C.md');
    assert.ok((await history.deleted('b')).document.includes('[[C]]'));
    assert.equal((await history.read('A.md')).frontmatter.status,'updated');
  });
  test(name+' guards queued submissions inside Blood and checks new external inputs',async t=>{
    const h=await open();
    t.after(()=>h.close());
    const race=await Promise.allSettled(['a','b'].map(id=>h.submit(create(id,id+'.md'),{...opts,ifVersion:0})));
    assert.equal(race[0].status,'fulfilled');
    assert.ok(error('concurrent_modification')(race[1].reason));
    assert.equal(h.version,1);
    await assert.rejects(h.checkpoint({ifVersion:0}),error('concurrent_modification'));
    const observed={id:'b',new:{path:'b.md',document:'x'.repeat(1048577)}};
    await assert.rejects(h.capture(observed,{stage:'head'}),error('too_large'));
    assert.equal(h.version,1);
    await h.append(observed);
    assert.equal(h.version,2);
    assert.equal((await h.holder('b')).document.length,1048577);
    await h.close();
    await assert.rejects(h.checkpoint(),/closed/);
  });
  test(name+' preserves unsigned metadata and replays interrupted file transitions',async t=>{
    const log=await open(files.state);
    t.after(()=>log.close());
    const original=await log.checkpoint();
    await assert.rejects(log.extend([...files.mutations,{ops:[]}]),error('empty_mutation'));
    assert.deepEqual(await log.checkpoint(),original);
    const legacy=new RecordHistory(engine,files.state);
    assert.deepEqual(await log.extend(files.mutations),legacy.extend(files.mutations));
    assert.deepEqual(await log.checkpoint(),legacy.checkpoint());
    const second=files.mutations[1].ops[0];
    const content={...second.content,size:18446744073709551615n};
    await log.append({...second,id:'large',path:'large.png',content},{clock_ms:42});
    assert.deepEqual((await log.holder('large')).content,content);
    assert.deepEqual((await log.lookup('LARGE.png')).content,content);
    const next=await openers[name==='native'?'wasm':'native'](await log.checkpoint());
    t.after(()=>next.close());
    assert.deepEqual(await next.checkpoint(),await log.checkpoint());
  });
}
test('two histories on one WASM instance are independently disposable',async t=>{
  const a=await openers.wasm(),b=await openers.wasm();
  t.after(()=>a.close());
  t.after(()=>b.close());
  await a.submit(create('a','a.md'),opts);
  assert.equal(await b.holder('a'),undefined);
  await a.close();
  await b.submit(create('b','a.md'),opts);
  assert.equal((await b.lookup('A.md')).id,'b');
});
