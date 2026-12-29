import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,utimesSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {nativeEngine,openNativeSession,openDirectory,RecordHistory,Collection,openHistory,wasmEngine,wasmSessions,wasmHistories} from '../lib/node.mjs';
import {startWatch} from '../lib/watch.mjs';
import {openHistoryStore} from '../lib/store.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const factories={
  native:{engine:nativeEngine(executable),session:(files,o)=>openNativeSession(files,{...o,executable}),
    history:(seed,o)=>openHistory(seed,{...o,backend:'native',executable})},
  wasm:{engine:await wasmEngine(wasm),session:await wasmSessions(wasm),history:await wasmHistories(wasm)}
};
const files={'a.md':'alpha\n','b.md':'bravo\n','c.md':'charlie\n'};
const mtimes={'a.md':0,'b.md':-1};
const ordered={select:['file.mtime'],order_by:[{field:'file.mtime'}]};
const byName={select:['file.mtime']};
const q={...ordered,where:'has(file.mtime)'};
const timesOf=r=>r.results.map(x=>x.values.mtime);
const state={files:{'a.md':'red\n','b.md':'see [[a]]\n'},ids:{a:'a.md',b:'b.md'},mtimes:{'a.md':-2,'b.md':1}};
const rename=(id,from,to)=>({op:'rename',id,from,to,update_refs:true});
const when=1767225600123;
const update={op:'update',id:'a',patch:{status:'new'}};
function folder(t){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','record-times-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
for(const [name,{session,engine,history}] of Object.entries(factories)){
  test(name+' snapshots, missing values and stale cursors on timestamp-only changes',async t=>{
    const live=await session(files,{mtimes});
    t.after(()=>live.close());
    const cold=new Collection(engine,files,{mtimes});
    assert.deepEqual(await live.snapshotWithTimes(),cold.snapshotWithTimes());
    assert.deepEqual(cold.snapshotWithTimes(),{files,mtimes});
    assert.deepEqual((await live.query(ordered)),cold.query(ordered));
    assert.deepEqual(timesOf(await live.query(byName)),['1970-01-01T00:00:00Z','1969-12-31T23:59:59.999Z',null]);
    assert.deepEqual((await live.query(q)).paths,['b.md','a.md']);
    const page=await live.page({...q,limit:1});
    const noChange=await live.sync({'a.md':'alpha\n'},{mtimes});
    assert.equal(noChange.version,1);
    const reply=await live.sync({},{mtimes:{'a.md':null,'c.md':4}});
    assert.equal(reply.version,2);
    assert.deepEqual((await live.query(q)).paths,['b.md','c.md']);
    assert.deepEqual(timesOf(await live.query(byName)),[null,'1969-12-31T23:59:59.999Z','1970-01-01T00:00:00.004Z']);
    const result=await live.plan({...q,op:'query_page',after:page.meta.next_cursor});
    assert.equal(result.results[0].error.code,'stale_cursor');
    const fresh=await session(files,{mtimes:{...mtimes,'c.md':5}});
    t.after(()=>fresh.close());
    const stale=await fresh.plan({...q,op:'query_page',after:page.meta.next_cursor});
    assert.equal(stale.results[0].error.code,'stale_cursor');
    assert.equal((await live.sync({'b.md':'altered'},{mtimes:{'b.md':2.5}})).error.code,'invalid_mtimes');
    assert.deepEqual(await live.snapshot(),files);
    await live.sync({'b.md':'altered','d.md':'new\n'},{mtimes:{'d.md':3}});
    assert.deepEqual((await live.query(q)).paths,['d.md','c.md']);
    await live.sync({'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n'});
    assert.deepEqual((await live.snapshotWithTimes()).mtimes,{'c.md':4,'d.md':3});
    await live.update('d.md',{priority:1});
    assert.deepEqual((await live.snapshotWithTimes()).mtimes,{'c.md':4});
    cold.update('b.md',{priority:5});
    assert.deepEqual(cold.snapshotWithTimes().mtimes,{'a.md':0});
    assert.deepEqual(cold.query(q).paths,['a.md']);
  });
  test(name+' captures mutation clocks only on byte changes, including reference rewrites',async t=>{
    const h=await history(state);
    t.after(()=>h.close());
    const expected=new RecordHistory(engine,state);
    assert.deepEqual((await h.query(q)).paths,['a.md','b.md']);
    for(const [i,op] of [rename('a','a.md','c.md'),update,update].entries()){
      const opts={clock_ms:when+i};
      const copy=await h.checkpoint();
      await h.preview(op,opts);
      assert.deepEqual(await h.checkpoint(),copy);
      assert.deepEqual(await h.submit(op,opts),expected.submit(op,opts));
      assert.deepEqual(await h.checkpoint(),expected.checkpoint());
      assert.deepEqual(await h.holder('a'),expected.current('a'));
      assert.equal((await h.holder('a')).mtime,i?when+1:-2);
      assert.equal((await h.holder('b')).mtime,when);
      assert.deepEqual(await h.query(q),expected.collection().query(q));
    }
    const copy=await h.checkpoint();
    const patch={...update,patch:{status:'ignored'}};
    await assert.rejects(h.submit([patch,{op:'create',id:'take',path:'c.md',body:'collision'}],{clock_ms:when+3}));
    assert.deepEqual(await h.checkpoint(),copy);
    await h.submit({op:'delete',id:'b'},{clock_ms:when+4});
    assert.deepEqual((await h.checkpoint()).mtimes,{'c.md':when+1});
    assert.equal((await h.deleted('b')).mtime,undefined);
    await h.submit({op:'create',id:'other',path:'b.md',body:'new'},{clock_ms:when+5});
    assert.deepEqual((await h.checkpoint()).mtimes,{'c.md':when+1,'b.md':when+5});
    const next=await history(await h.checkpoint());
    t.after(()=>next.close());
    assert.deepEqual(await next.query(q),await h.query(q));
  });
  test(name+' omits capture times by default and clears unknown writer times',async t=>{
    const legacy=await history({...state,mtimes:undefined});
    t.after(()=>legacy.close());
    await legacy.submit(update,{clock_ms:when});
    assert.deepEqual((await legacy.query(q)).paths,[]);
    assert.equal(Object.hasOwn(await legacy.checkpoint(),'mtimes'),false);
    const h=await history(state);
    t.after(()=>h.close());
    await h.capture({op:'document',id:'a',base:{path:'a.md',document:'red\n'},new:{path:'a.md',document:'updated\n'}});
    assert.deepEqual((await h.query(q)).paths,['b.md']);
    assert.deepEqual((await h.checkpoint()).mtimes,{'b.md':1});
  });
}
test('captured modification times survive SQLite checkpoints and backend changes',async t=>{
  const dir=folder(t);
  const path=join(dir,'times.sqlite');
  const first=await openHistoryStore(path,{initial:state,backend:'native',executable});
  try{
    await first.submit([rename('a','a.md','c.md')],{key:'rename',clock_ms:when});
    await first.saveCheckpoint();
  }finally{await first.close();}
  const second=await openHistoryStore(path,{backend:'wasm',wasm});
  try{
    assert.equal((await second.holder('a')).mtime,-2);
    assert.equal((await second.holder('b')).mtime,when);
    assert.deepEqual(timesOf(await second.query(q)),['1969-12-31T23:59:59.998Z','2026-01-01T00:00:00.123Z']);
    await second.submit([update],{key:'edit',clock_ms:when+1});
    assert.deepEqual((await second.query(q)).paths,['b.md','c.md']);
    await second.verify();
  }finally{await second.close();}
});

test('query and Bases order share captured times with explicit per-view overrides',async t=>{
  const engine=factories.wasm.engine;
  const samples={...openDirectory(engine,'examples/bases').files};
  const path='Views/Newest.base';
  samples[path]='views:\n  - type: table\n    order: [file.name, file.mtime]\n    sort:\n      - property: file.mtime\n        direction: DESC\n';
  const list=Object.keys(samples).filter(p=>/\.(md|base)$/.test(p)&&!p.startsWith('_'));
  const times=Object.fromEntries(list.map((p,i)=>[p,when+i*60000]));
  const view={clock:'2026-01-09T01:00:00Z',timezone:'UTC',limit:3};
  for(const {session} of Object.values(factories)){
    const db=await session(samples,{mtimes:times});
    t.after(()=>db.close());
    const newest=async options=>(await db.executeBase(path,{...view,...options})).rows[0];
    const expected=list.at(-1);
    assert.equal((await newest()).path,expected);
    assert.equal((await newest()).cells[1].unavailable,undefined);
    assert.equal((await newest({observations:{[list[0]]:{modified_ms:when+1000000}}})).path,list[0]);
    assert.equal((await newest()).path,expected);
    await db.sync({},{mtimes:{[list[1]]:when+2000000}});
    assert.equal((await newest()).path,list[1]);
    const query=await db.query({where:'has(file.mtime)',order_by:[{field:'file.mtime',direction:'desc'}]});
    assert.equal(query.paths[0],list[1]);
  }
});
test('directory times are opt-in and an mtime-only rescan refreshes the watcher',async t=>{
  const root=folder(t);
  const stamp=(p,seconds)=>utimesSync(join(root,p),seconds,seconds);
  for(const [i,p] of Object.keys(files).entries()){
    writeFileSync(join(root,p),files[p]);
    stamp(p,1767225600+i);
  }
  const engine=factories.native.engine;
  const operation={...q,op:'query'};
  assert.deepEqual(openDirectory(engine,root).plan(operation).results[0].paths,[]);
  const capture=openDirectory(engine,root,{fileTimes:true});
  assert.equal(capture.mtimes['a.md'],1767225600000);
  assert.deepEqual(timesOf(capture.plan(operation).results[0]),[
    '2026-01-01T00:00:00Z','2026-01-01T00:00:01Z','2026-01-01T00:00:02Z']);
  const batches=[];
  const watcher=await startWatch(engine,root,{executable,backend:'native',intervalMs:0,fileTimes:true,onChange:r=>batches.push(r)});
  t.after(()=>watcher.close());
  assert.deepEqual((await watcher.query(q)).paths,['a.md','b.md','c.md']);
  stamp('a.md',1767225603);
  assert.deepEqual(await watcher.refresh(),{version:2,events:[],pending:false});
  assert.deepEqual((await watcher.query(q)).paths,['b.md','c.md','a.md']);
  assert.equal(batches.length,1);
  assert.deepEqual(await watcher.refresh(),{version:2,events:[],pending:false});
  assert.equal(batches.length,1);
});
test('native directory pages and Node WASM command share exact timestamps and detect a touch',{skip:!!process.env.MDBASE_DEV},t=>{
  const root=folder(t);
  for(const [i,p] of Object.keys(files).entries()){
    writeFileSync(join(root,p),files[p]);
    utimesSync(join(root,p),1767225600,1767225600+i);
  }
  const cli=(node,last)=>{
    const args=['-C',root,'page','--limit','1','--file-times','--sort','file.mtime','--select','file.mtime'];
    if(last)args.push('--after','-');
    const proc=spawnSync(node?process.execPath:executable,node?['bin/mdbase-blood.mjs',...args]:args,
      {input:last?JSON.stringify(last):'',encoding:'utf8'});
    assert.ok(proc.stdout,proc.stderr);
    return [proc.status,JSON.parse(proc.stdout)];
  };
  const [code,first]=cli(false);
  assert.equal(code,0);
  assert.deepEqual(timesOf(first),['2026-01-01T00:00:00Z']);
  const [ok,next]=cli(true,first);
  assert.equal(ok,0);
  assert.deepEqual(timesOf(next),['2026-01-01T00:00:01Z']);
  utimesSync(join(root,'a.md'),1767225600,1767225605);
  const [bad,error]=cli(false,next);
  assert.notEqual(bad,0);
  assert.equal(error.error.code,'stale_cursor');
});

test('both CLI watchers publish one new order after a timestamp-only touch',
  {skip:!!process.env.MDBASE_DEV,timeout:20000},async t=>{
    const {spawn}=await import('node:child_process');
    const {createInterface}=await import('node:readline');
    const {once}=await import('node:events');
    for(const node of [false,true]){
      const root=folder(t);
      for(const [i,p] of Object.keys(files).entries()){
        writeFileSync(join(root,p),files[p]);
        utimesSync(join(root,p),1767225600,1767225600+i);
      }
      const args=['-C',root,'watch','query','--count','1','--interval','30','--file-times','--sort','file.mtime','--select','file.mtime'];
      const child=spawn(node?process.execPath:executable,node?['bin/mdbase-blood.mjs',...args]:args);
      const end=once(child,'close');
      t.after(()=>{if(child.exitCode===null&&!child.signalCode)child.kill();});
      let error='';
      child.stderr.setEncoding('utf8').on('data',s=>error+=s);
      const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
      const read=async()=>{
        const {done,value}=await lines.next();
        assert.ok(!done,error);
        return JSON.parse(value);
      };
      const ready=await read();
      assert.deepEqual(ready.query.paths,['a.md','b.md','c.md']);
      utimesSync(join(root,'a.md'),1767225600,1767225603);
      const update=await read();
      assert.deepEqual(update.query.paths,['b.md','c.md','a.md']);
      assert.deepEqual(update.events,[]);
      assert.equal(update.version,2);
      assert.equal((await end)[0],0,error);
    }
  });
