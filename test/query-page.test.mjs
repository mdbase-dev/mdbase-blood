import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {nativeEngine,Collection,openNativeSession,wasmEngine,wasmSessions} from '../lib/node.mjs';
import {openHistoryStore} from '../lib/store.mjs';
import {snapshot,path} from '../scripts/bench-data.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const engine=await wasmEngine(wasm);
const sessions={native:(files,o)=>openNativeSession(files,{...o,executable}),wasm:await wasmSessions(wasm)};
const inventory=snapshot(53,true),clock='2026-12-31T13:01:02.345Z';
const query={types:['task'],order_by:[{field:'priority',direction:'desc'},{field:'status'}],select:['title','priority'],clock};
const promised=()=>{throw Error('unexpected call to the host clock');};
async function check(db,after,code='stale_cursor',input=query){
  const report=await db.plan({op:'query_page',...input,after});
  assert.equal(report.valid,false);
  assert.equal(report.results[0].error.code,code);
  assert.equal(report.results[0].results,undefined);
  assert.deepEqual({...report.changes},{});
}
function reseal(value){
  const sort=v=>Array.isArray(v)?v.map(sort):typeof v==='object'&&v!==null?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort(v[k])])):v;
  const {digest,...rest}=value;
  return {...rest,digest:'sha256:'+createHash('sha256').update(JSON.stringify(sort(rest))).digest('hex')};
}

test('a native query continues on WASM, cold and resident, with only one clock capture',async t=>{
  let calls=0;
  const native=await sessions.native(inventory,{now:()=>{calls++;return clock;}});
  const guest=await sessions.wasm(inventory,{now:promised});
  t.after(async()=>{await native.close();await guest.close();});
  const cold=new Collection(engine,inventory,{now:promised});
  const dbs=[native,guest,cold,new Collection(nativeEngine(executable),inventory,{now:promised})];
  const input={...query,where:'today() == date("2027-01-01")',timezone:'Australia/Melbourne',
    select:['title','status',{name:'captured',expr:'now()'}],include_body:true};
  delete input.clock;
  const all=await native.query({...input,clock});
  assert.equal(all.paths.length,53);
  let i=0,after;
  const paths=[],rows=[];
  do{
    const limit=1+(i%4)*2;
    const result=await dbs[i%dbs.length].page({...input,limit},after);
    assert.ok(result.paths.length<=limit);
    assert.equal(result.meta.total_count,53);
    assert.deepEqual(result.diagnostics,all.diagnostics);
    after=result.meta.next_cursor;
    assert.equal(result.meta.has_more,after!==null);
    if(after){
      assert.deepEqual(reseal(after),after);
      assert.equal(after.stamp.clock.local_date,'2027-01-01');
      assert.equal(after.keys.length,2);
      assert.equal(after.path,result.paths.at(-1));
    }
    paths.push(...result.paths);rows.push(...result.results);
    assert.ok(++i<25);
  }while(after!==null);
  assert.equal(calls,1);
  assert.deepEqual(paths,all.paths);
  assert.deepEqual(rows,all.results);
});

for(const [name,open] of Object.entries(sessions)){
  test(name+' continuation verifies snapshot, canonical key bytes, path, query and captured clock',async t=>{
    const db=await open(inventory,{now:promised});
    t.after(()=>db.close());
    const q={...query,limit:4,'x-blood-page':true};
    const a=await db.page(q);
    const token=a.meta.next_cursor;
    assert.equal(a.meta['x-blood-page'].mode,'build');
    const b=await db.page(q,token);
    assert.deepEqual(b.meta['x-blood-page'],{mode:'reuse',evaluated:0});
    await db.page({...query,where:'status == "done"'});
    const again=await db.page({...query,limit:4},token);
    assert.deepEqual(again.results,b.results);
    assert.equal(again.meta['x-blood-page'],undefined);
    await check(db,null);
    for(const edit of [
      t=>t.keys.pop(),t=>t.keys[0].kind=255,t=>t.keys[0].key='0200008000000000000001',
      t=>t.keys[1].key='eda080',t=>t.keys[1].extra=true,t=>t.stamp.version=1,
      t=>t.path='missing.md',t=>t.path=path(1),t=>t.other=true,
      t=>t.stamp.generation='0'.repeat(64),t=>t.stamp.clock.local_date='2027-01-01'
    ]){
      const changed=structuredClone(token);
      edit(changed);
      await check(db,changed);
      await check(db,reseal(changed));
    }
    for(const change of [{clock:'2026-12-31T13:01:02.346Z'},{select:['priority']},{where:'true'},{types:[]},
      {order_by:[{field:'priority'}]},{context:{this:{path:path(0)}}},{include_body:true},{timezone:'Australia/Melbourne'}]){
      await check(db,token,'stale_cursor',{...query,...change});
    }
    for(const overrides of [{limit:0},{limit:1025},{offset:1}]){
      await check(db,undefined,'invalid_page',{...query,...overrides});
    }
    assert.equal((await db.sync({[path(52)]:inventory[path(52)]})).valid,true);
    assert.deepEqual((await db.page({...query,limit:4},token)).paths,b.paths);
    const failed=await db.sync({'mdbase.yaml':'spec_version: broken'});
    assert.equal(failed.valid,false);
    assert.deepEqual((await db.page({...query,limit:4},token)).paths,b.paths);
    for(const delta of [{[path(52)]:'changed'},{[path(52)]:inventory[path(52)]},{'other.md':'new'},{'other.md':null},
      {'_types/task.md':inventory['_types/task.md']+'\nupdated description\n'}]){
      const prior=(await db.page(q)).meta.next_cursor;
      assert.equal((await db.sync(delta)).valid,true);
      await check(db,prior);
      await check(db,token);
    }
  });
  test(name+' computed orders, summaries, diagnostics and links survive keyset pagination',async t=>{
    const files={...inventory,[path(5)]:inventory[path(5)].replace('priority: 1','priority: oops')};
    const db=await open(files,{now:promised});
    t.after(()=>db.close());
    for(const overrides of [{},{where:'priority >= 2'},
      {order_by:[{field:'file.path',direction:'desc'}],group_by:[{field:'status'}],summaries:[{function:'count',field:'title'}]},
      {order_by:[{field:'due'},{field:'tags'}],projections:{p:'file.name'},select:[{name:'n',expr:'projection.p'}]},
      {select:[{name:'computed',expr:'priority * 2'}],order_by:[{field:'computed'}]},
      {order_by:[],where:'file.hasLink("[[Tasks/000001]]") || status == "done"'},
      {where:'false'},{where:'status == "done"',context:{this:{path:path(0)}}}]){
      const q={...query,...overrides};
      const full=await db.query(q);
      const rows=[];
      let pages=0;
      for await(const batch of db.pages({...q,limit:7})){
        assert.deepEqual(batch.diagnostics,full.diagnostics);
        assert.deepEqual(batch.meta.groups,full.meta.groups);
        rows.push(...batch.results);
        if(batch.meta.next_cursor)batch.meta.next_cursor.path='edited outside iterator';
        assert.ok(++pages<12);
      }
      assert.deepEqual(rows,full.results);
      assert.equal(pages,Math.max(1,Math.ceil(rows.length/7)));
    }
  });
}
test('a cursor on a different inventory with equal version cannot be replayed',async()=>{
  const one=new Collection(engine,inventory);
  const after=one.page({...query,limit:1}).meta.next_cursor;
  for(const delta of [{[path(0)]:inventory[path(0)]+'\nbody drift'},{'_types/task.md':inventory['_types/task.md']+'\n# Changed'}]){
    await check(new Collection(engine,{...inventory,...delta}),after);
  }
});
test('page --after reads a prior page or just the cursor, across CLI backends',()=>{
  const variants=[[executable,[]]];
  if(!process.env.MDBASE_DEV)variants.push([process.execPath,['bin/mdbase-blood.mjs']]);
  for(const [index,[cli,prefix]] of variants.entries()){
    const args=['-C','examples/tasks','page','--limit','1','--select','title','--sort=-priority'];
    const next=(cmd,p,input,ok=true)=>{
      const reply=spawnSync(cmd,[...p,...args,...(input===undefined?[]:['--after','-'])],{input:JSON.stringify(input),encoding:'utf8'});
      assert.equal(reply.status===0,ok,reply.stderr+reply.stdout.slice(0,120));
      return ok?JSON.parse(reply.stdout):undefined;
    };
    const a=next(cli,prefix);
    const [other,np]=variants[(index+1)%variants.length];
    const b=next(other,np,a);
    const c=next(cli,prefix,b.meta.next_cursor);
    assert.equal(c.meta.next_cursor,null);
    assert.equal(new Set([...a.paths,...b.paths,...c.paths]).size,3);
    next(other,np,c,false);
  }
});
test('a durable page survives checkpoint reopening and rejects another writer advancing the head',async t=>{
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','query-pages-'));
  const file=join(dir,'store.sqlite');
  const stores=[];
  t.after(async()=>{for(const db of stores)await db.close();rmSync(dir,{recursive:true,force:true});});
  const first=await openHistoryStore(file,{initial:{files:{'a.md':'a','b.md':'b','c.md':'c'},ids:{a:'a.md',b:'b.md',c:'c.md'}},backend:'native',executable});
  stores.push(first);
  const create=id=>first.submit([{op:'create',path:id+'.md',id,body:id}],{clock_ms:1767225600000,key:'add/'+id});
  await create('d');
  const q={limit:1,select:['file.path'],clock};
  const a=await first.page(q);
  await first.saveCheckpoint();
  const other=await openHistoryStore(file,{backend:'wasm',wasm});
  stores.push(other);
  assert.equal((await other.profile(q)).supported,true);
  assert.equal((await other.indexKeys([{value:42}])).keys[0].kind,2);
  const b=await other.page(q,a.meta.next_cursor);
  assert.deepEqual(b.paths,['b.md']);
  await create('e');
  await assert.rejects(other.page(q,b.meta.next_cursor),e=>e.cause?.results?.[0]?.error?.code==='stale_cursor');
});
