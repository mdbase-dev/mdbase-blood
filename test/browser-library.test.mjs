import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {wasmSessions} from '../lib/session.mjs';
import {hostedSessions} from '../lib/saved-session.mjs';
import {createWorkspace} from '../examples/browser/workspace.mjs';
import {openBrowserLibrary,BrowserStoreError} from 'mdbase-blood/browser';

const module=await WebAssembly.compile(readFileSync(process.env.MDBASE_DEV?'build/dev.wasm':'build/mdbase.wasm'));
const open=await wasmSessions(module);
const input={
  'z.md':'---\ntitle: Lake\n---\n[[a]]',
  'a.md':'---\ntitle: Bay\n---\n[[z]]',
  '🍷.md':'', ['__proto__']:'data', 'constructor':''
};
const mtimes={'a.md':-10,'🍷.md':0,'z.md':9223372036854775807n};

// The browser harness tests real IndexedDB. This adapter logs write sets
// and can pause an otherwise valid write between proposal and commitment.
function fixture(t){
  const state=new Map(),writes=[];
  function check(current,prior) {
    if(!current||prior.id!==current.id||prior.version!==current.version)
      throw new BrowserStoreError('concurrent_modification','reopen');
  }
  const store={
    async list(){return [...state.values()].map(s=>structuredClone(s.head));},
    async load(name){
      if(!state.has(name))throw new BrowserStoreError('not_found','missing');
      return structuredClone(state.get(name));
    },
    async publish(expected,head,rows,removed) {
      await this.suspend?.();
      const prev=state.get(head.name);
      if(expected)check(prev?.head,expected);
      else if(prev)throw new BrowserStoreError('already_exists','duplicate');
      const docs=new Map(prev?.rows.map(row=>[row.path,row]));
      for(const path of removed)docs.delete(path);
      for(const row of rows)docs.set(row.path,structuredClone(row));
      writes.push({rows:rows.map(row=>row.path),removed});
      state.set(head.name,{head:structuredClone(head),rows:[...docs.values()].reverse()});
    },
    async remove(info){check(state.get(info.name)?.head,info);state.delete(info.name);},
    close(){},
  };
  const library=hostedSessions(open,store);
  async function track(p){const db=await p;t.after(()=>db.close());return db;}
  t.after(()=>library.close());
  return {library,writes,store,state,track};
}

test('saved sessions persist bytes, stable order, exact times, revisions and query results',async t=>{
  const {library,writes,track}=fixture(t);
  const a=await track(library.create(' Notes ',input,{mtimes}));
  const initial=a.info;
  assert.deepEqual(await library.list(),[initial]);
  assert.equal(initial.name,'Notes');
  assert.equal(initial.version,1);
  assert.equal(initial.count,5);
  assert.equal(initial.bytes,Object.entries(input).reduce((n,[k,v])=>n+Buffer.byteLength(k)+Buffer.byteLength(v),0));
  assert.deepEqual(await a.snapshotWithTimes(),{files:input,mtimes});
  const b=await track(library.open('Notes'));
  assert.deepEqual(await a.snapshotWithTimes(),await b.snapshotWithTimes());
  assert.deepEqual(Object.keys(await a.snapshot()),Object.keys(await b.snapshot()));
  assert.deepEqual(await b.query(),await a.query());
  const edit={op:'update',path:'a.md',patch:{title:'Bay II'}};
  const plan=await a.plan(edit,{ifVersion:1n});
  assert.equal(plan.valid,true);
  assert.equal(plan.version,1);
  assert.equal(writes.length,1);
  assert.equal((await a.run(edit,{ifVersion:2})).error.code,'concurrent_modification');
  assert.equal((await a.run(edit,{ifVersion:1})).version,2);
  assert.deepEqual(writes[1],{rows:['a.md'],removed:[]});
  assert.equal((await b.read('a.md')).frontmatter.title,'Bay');
  assert.ok(await b.refresh());
  assert.equal(await b.refresh(),false);
  assert.equal((await b.read('a.md')).frontmatter.title,'Bay II');
  assert.equal(b.version,2);
  assert.equal((await b.run(edit,{ifVersion:1})).error.code,'concurrent_modification');
  assert.equal((await b.sync({}, {ifVersion:2n,mtimes:{'a.md':22}})).version,3);
  assert.equal((await b.sync({}, {mtimes:{'a.md':22}})).version,3);
  assert.equal(writes.length,3);
  assert.deepEqual(writes.at(-1),{rows:['a.md'],removed:[]});
  const c=await track(library.open('Notes'));
  assert.equal(c.version,3);
  assert.deepEqual((await c.snapshotWithTimes()).mtimes,{...mtimes,'a.md':22});
  const prev=c.info;
  await c.rename('a.md','c.md',{update_refs:true});
  assert.match((await c.snapshot())['z.md'],/\[\[c\]\]/);
  assert.equal(c.version,prev.version+1);
  assert.deepEqual(writes.at(-1).removed,['a.md']);
  await assert.rejects(library.remove(prev),{code:'concurrent_modification'});
  const d=await track(library.open('Notes'));
  assert.deepEqual(await d.snapshotWithTimes(),await c.snapshotWithTimes());
  assert.deepEqual(Object.keys(await d.snapshot()),Object.keys(await c.snapshot()));
  assert.deepEqual(d.info,c.info);
});

test('failed storage and competing writers restore the previous committed WASM collection',async t=>{
  const {library,writes,track,store}=fixture(t);
  const a=await track(library.create('Notes',input,{mtimes}));
  const b=await track(library.open('Notes'));
  const before=a.info,catalog=a.catalog;
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  store.suspend=()=>{entered.resolve();return gate.promise;};
  const pending=a.sync({'new.md':'proposed'});
  await entered.promise;
  assert.deepEqual(a.info,before);
  assert.deepEqual(a.catalog,catalog);
  const snapshot=a.snapshotWithTimes();
  assert.deepEqual(await b.snapshot(),input);
  gate.reject(new DOMException('Out of space','QuotaExceededError'));
  await assert.rejects(pending,{name:'QuotaExceededError'});
  assert.deepEqual(await snapshot,{files:input,mtimes});
  assert.deepEqual(a.info,before);
  delete store.suspend;
  const result=await Promise.allSettled([a.sync({'a.md':'first'}),b.sync({'z.md':'second'})]);
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  const lost=result.findIndex(x=>x.status==='rejected');
  assert.equal(result[lost].reason.code,'concurrent_modification');
  const loser=[a,b][lost],winner=[b,a][lost];
  assert.deepEqual(await loser.snapshotWithTimes(),{files:input,mtimes});
  assert.equal(loser.version,1);
  assert.ok(await loser.refresh());
  assert.equal(loser.version,2);
  assert.deepEqual(await loser.snapshotWithTimes(),await winner.snapshotWithTimes());
  assert.equal(writes.length,2);
  const [one,two]=await Promise.all([loser.sync({'b.md':'one'},{ifVersion:2}),loser.sync({'b.md':'two'},{ifVersion:2})]);
  assert.equal(one.version,3);
  assert.equal(two.error.code,'concurrent_modification');
  assert.equal((await loser.snapshot())['b.md'],'one');
});

test('duplicate names, deletion, reuse, damaged storage and closed sessions fail safely',async t=>{
  const {library,writes,track,state}=fixture(t);
  await assert.rejects(library.create(' \n'),/name/);
  await assert.rejects(library.create('\ud800'),/name/);
  await assert.rejects(library.create('Demo',{'../unsafe':'x'}));
  const a=await track(library.create('Demo',input));
  await assert.rejects(library.create('Demo',{}),{code:'already_exists'});
  const info=a.info;
  info.version=88;
  assert.equal(a.version,1);
  await library.remove(a.info);
  await assert.rejects(library.open('Demo'),{code:'not_found'});
  const b=await track(library.create('Demo',{}));
  assert.notEqual(b.info.id,a.info.id);
  assert.equal(b.info.version,a.info.version);
  await assert.rejects(a.refresh(),{code:'replaced'});
  await assert.rejects(a.sync({'a.md':'another'}),{code:'concurrent_modification'});
  await assert.rejects(library.remove(a.info),{code:'concurrent_modification'});
  assert.deepEqual(await a.snapshot(),input);
  assert.deepEqual(await b.snapshot(),{});
  assert.equal((await b.sync({'../outside':'x'})).valid,false);
  assert.equal(writes.length,2);
  const pending=b.sync({'a.md':'one'});
  await b.close();
  assert.ok((await pending).valid);
  await assert.rejects(b.snapshot(),{code:'closed'});
  state.get('Demo').rows=[];
  await assert.rejects(library.open('Demo'),{code:'damaged'});
  await library.remove(b.info);
  assert.deepEqual(await library.list(),[]);
  library.close();
  await assert.rejects(library.list(),{code:'closed'});
});

test('storage is optional and unavailable APIs produce a useful error',async()=>{
  await assert.rejects(openBrowserLibrary(module),{code:'unavailable'});
});

test('the workspace only persists after opt-in and keeps a stale draft fork separate from its source',async t=>{
  const {store,writes}=fixture(t);
  let opens=0;
  const workspace=async()=>{
    const run=await createWorkspace(module,{},async()=>{opens++;return store;});
    t.after(()=>run('close'));
    return run;
  };
  const a=await workspace(),b=await workspace();
  const {version}=await a('open',{files:input});
  const operation={op:'update',path:'a.md',patch:{title:'Draft'}};
  const first=await a('save',{version,operation});
  const edited=await a('export');
  assert.equal(opens,0);
  assert.equal(writes.length,0);
  await assert.rejects(a('copy',{version,name:'test'}),/before saving/);
  const current=await a('copy',{version:first.version,name:'test'});
  assert.equal(writes.length,1);
  assert.ok(current.undo);
  assert.equal(current.version,1);
  const {saved}=await b('open',{saved:current.saved});
  assert.deepEqual(await b('export'),edited);
  const renamed={version:saved.version,operation:{op:'rename',from:'a.md',to:'b.md',update_refs:true}};
  const preview=await b('preview',renamed);
  assert.match(preview.changes['z.md'],/\[\[b\]\]/);
  const undone=await a('undo',{version:current.version});
  assert.deepEqual(await a('export'),input);
  await assert.rejects(b('apply',{version:saved.version}),{code:'concurrent_modification'});
  assert.deepEqual(await b('export'),edited);
  const fork=await b('copy',{version:saved.version,name:'fork'});
  await assert.rejects(b('apply',{version:fork.version}),/Preview/);
  await b('preview',renamed);
  const change=await b('apply',{version:fork.version});
  assert.deepEqual(await a('export'),input);
  const after=await b('export');
  assert.match(after['z.md'],/\[\[b\]\]/);
  const detached=await b('remove',{info:change.saved});
  assert.equal(detached.saved,undefined);
  assert.deepEqual(await b('export'),after);
  await b('undo',{version:detached.version});
  assert.deepEqual(await b('export'),edited);
  const catalog=await a('saved');
  assert.deepEqual(catalog,[undone.saved]);
  const alive=await a('redo',{version:undone.version});
  assert.deepEqual(await a('export'),edited);
  await assert.rejects(a('remove',{info:undone.saved}),/Reopen/);
  await a('remove',{info:alive.saved});
  assert.deepEqual(await a('saved'),[]);
});
