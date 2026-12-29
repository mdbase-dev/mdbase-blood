import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession,wasmSessions,wasmEngine,nativeEngine,Collection,openDirectory} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const engines={native:nativeEngine(binary),wasm:await wasmEngine(bytes)};
const sessions={native:files=>openNativeSession(files,{executable:binary}),wasm:await wasmSessions(bytes)};
const projects='Views/Projects.base';
const estimates='Views/Estimates.base';
const clock='2026-12-29T15:00:00.123Z';
const opts={property_types:{due:'date',scheduled:'date'},window:{offset:0,limit:1},clock};
const stat='x-blood-index';
const load=engine=>({...openDirectory(engine,'examples/bases').files});
async function check(engine,db,files,mode,options={},path=projects) {
  const request={...opts,...options};
  const page=await db.executeBase(path,{...request,[stat]:true});
  assert.equal(page[stat],mode);
  delete page[stat];
  const fresh=new Collection(engine,files).executeBase(path,request);
  assert.deepEqual(page,fresh);
  return page;
}

for(const [backend,start] of Object.entries(sessions)) {
  const engine=engines[backend];
  test(backend+' paged order survives display changes, checks budgets, revision and successful edits',async t=>{
    const files=load(engine);
    const db=await start(files);
    t.after(()=>db.close());
    const page=await check(engine,db,files,'build');
    const next={window:{offset:1,limit:2},row_properties:['title','hours'],if_revision:page.revision};
    await check(engine,db,files,'reuse',next);
    await assert.rejects(()=>db.executeBase(projects,{...opts,if_revision:'stale'}),/concurrent_modification/);
    await assert.rejects(()=>db.executeBase(projects,{...opts,cancelled:true}),/query_cancelled/);
    await assert.rejects(()=>db.executeBase(projects,{...opts,max_allocation:256}),/query_budget_exceeded/);
    await assert.rejects(()=>db.executeBase(projects,{...opts,max_steps:2}),/query_budget_exceeded/);
    await assert.rejects(()=>db.executeBase(projects,{...opts,row_properties:['dup','dup']}),/invalid_bases_request/);
    const first=page.rows[0].path;
    const noop=await db.sync({[first]:files[first]});
    assert.equal(noop.version,1);
    const rejected=await db.run([{op:'update',path:first,patch:{status:'done'}},{op:'delete',path:'no.md'}]);
    assert.equal(rejected.valid,false);
    const preview=await db.plan({op:'update',path:first,patch:{status:'done'}});
    assert.equal(preview.valid,true);
    await check(engine,db,files,'reuse',next);
    const result=await db.run({op:'update',path:first,patch:{status:'done'}});
    assert.equal(result.valid,true);
    Object.assign(files,result.changes);
    const changed=await check(engine,db,files,'refresh');
    assert.equal(changed.matched,page.matched-1);
    await check(engine,db,files,'reuse',next);
    const added='Tasks/extra.md';
    files[added]=files['Tasks/travel.md'];
    await db.sync({[added]:files[added]});
    await check(engine,db,files,'refresh');
    delete files[added];
    await db.sync({[added]:null});
    await check(engine,db,files,'refresh');
  });

  test(backend+' inventories, flags, observations and source replacements cannot alias a saved order',async t=>{
    const files=load(engine);
    const db=await start(files);
    t.after(()=>db.close());
    const inventory_order=(await db.query({select:['file.path']})).results.map(r=>r.path).reverse();
    const request={inventory_order};
    await check(engine,db,files,'build',request);
    await check(engine,db,files,'reuse',{...request,clock:'2027-05-02T04:00:00Z'});
    await check(engine,db,files,'build',{inventory_order:[...inventory_order].reverse()});
    await assert.rejects(()=>db.executeBase(projects,{...opts,inventory_order:inventory_order.slice(1)}),/tie_order/);
    await check(engine,db,files,'build',{property_types:{}});
    await check(engine,db,files,'build',{property_types:{},timezone:'UTC'});
    const observations=Object.fromEntries(inventory_order.map(path=>[path,{created_ms:1000,created_origin:'create_log'}]));
    const a=await check(engine,db,files,'build',{observations},estimates);
    const path=a.rows[0].path;
    observations[path].created_ms=15000;
    const b=await check(engine,db,files,'build',{observations},estimates);
    assert.notEqual(a.rows[0].cells[4].value,b.rows[0].cells[4].value);
    await check(engine,db,files,'reuse',{observations},estimates);
    await check(engine,db,files,'build',{observations,index:1},estimates);
    files[projects]='filters: file.inFolder("Tasks")\nviews:\n  - type: table\n    order: [title]\n';
    await db.sync({[projects]:files[projects]});
    await check(engine,db,files,'build');
    await check(engine,db,files,'reuse');
  });

  test(backend+' reachable clock dependencies invalidate grouped order and summary requests',async t=>{
    const files=load(engine);
    files[projects]='filters: file.inFolder("Tasks")\nformulas:\n  stamp: today().format("YYYY-MM-DD")\nviews:\n'+
      '  - type: table\n    order: [title, formula.stamp]\n    groupBy: {property: formula.stamp, direction: ASC}\n';
    const db=await start(files);
    t.after(()=>db.close());
    const today=await check(engine,db,files,'build');
    await check(engine,db,files,'reuse');
    const later={clock:'2027-05-02T04:00:00Z'};
    const tomorrow=await check(engine,db,files,'build',later);
    assert.notEqual(today.groups[0].key,tomorrow.groups[0].key);
    await check(engine,db,files,'reuse',later);
    await check(engine,db,files,'build',{},estimates);
    await check(engine,db,files,'build',later,estimates);
  });

  test(backend+' membership edits refresh summaries over a source limit, identity or invalid inputs drop the order',async t=>{
    const files=load(engine);
    files['mdbase.yaml']+='  id_field: id\n';
    const db=await start(files);
    t.after(()=>db.close());
    const change=async delta=>{
      assert.equal((await db.sync(delta)).valid,true);
      Object.assign(files,delta);
    };
    const limited={window:{offset:0,limit:5},row_properties:['hours','status','id']};
    const base=mode=>check(engine,db,files,mode,limited,estimates);
    const before=await base('build');
    assert.deepEqual(before.summaries,{hours:4,due:'2027-01-28'});
    const a='Tasks/travel.md',b='Tasks/venue.md',c='Tasks/notes.md';
    await change({[b]:files[b].replace('hours: 1.5','hours: 10')});
    const after=await base('refresh');
    assert.equal(after.summaries.hours,12.5);
    assert.deepEqual(before.rows,after.rows);
    assert.equal(after.window.total_rows,2);
    await change({[a]:files[a].replace('open','done'),[c]:files[c].replace('done','open')});
    await change({[b]:files[b].replace('hours: 10','hours: 0')});
    await change({[c]:files[c].replace('hours: 3','hours: 7')});
    const combined=await base('refresh');
    assert.equal(combined.matched,3);
    assert.deepEqual(combined.summaries,{hours:9,due:'2026-12-03'});
    await change({[a]:files[a].replace('title:', 'id: north\ntitle:')});
    await base('build');
    await change({[a]:files[a].replace('north','south')});
    await base('build');
    const original=files[a];
    await change({[a]:'---\na: [\n---\n'});
    await assert.rejects(()=>db.executeBase(estimates,opts),/raw_frontmatter_unavailable/);
    await change({[a]:original});
    await base('build');
    await base('reuse');
    const noTags='filters: file.inFolder("Tasks")\nviews:\n  - type: table\n    order: [file.tags, file.size]\n';
    await change({[projects]:noTags});
    await check(engine,db,files,'build');
    await change({[a]:original+'**#task**\n'});
    await check(engine,db,files,'build');
    await check(engine,db,files,'reuse');
    await change({[a]:original});
    await check(engine,db,files,'build');
  });

  test(backend+' bounded order keys and edit queues take the full path when needed',async t=>{
    const files=load(engine);
    const paths=Array.from({length:65},(_,i)=>'Notes/'+i+'.md');
    for(const p of paths) files[p]='Unrelated';
    const db=await start(files);
    t.after(()=>db.close());
    const delta=async n=>{
      const changes=Object.fromEntries(paths.slice(0,n).map(p=>[p,files[p]+'x']));
      assert.ok((await db.sync(changes)).valid);
      Object.assign(files,changes);
    };
    await check(engine,db,files,'build');
    await delta(64);
    await check(engine,db,files,'refresh');
    await delta(65);
    await check(engine,db,files,'build');
    const custom={max_allocation:3145728,max_steps:2000000};
    await check(engine,db,files,'build',custom);
    await check(engine,db,files,'reuse',custom);
    await delta(1);
    await check(engine,db,files,'build',custom);
    for(const observations of [
      Object.fromEntries(Array.from({length:257},(_,i)=>[i+'.md',{}])),
      {'Tasks/travel.md':{unused:'x'.repeat(262144)}}
    ]) {
      await check(engine,db,files,'build',{observations});
      await check(engine,db,files,'build',{observations});
    }
  });
}

for(const [backend,start] of Object.entries(sessions)) {
  const engine=engines[backend];

  test(backend+' resolves unchanged link groups again when a nearer target appears, disappears or moves',async t=>{
    const files=load(engine);
    const db=await start(files);
    t.after(()=>db.close());
    const page=mode=>check(engine,db,files,mode,{window:{offset:0,limit:10}});
    const sync=async(delta)=>{
      assert.ok((await db.sync(delta)).valid);
      for(const [p,data] of Object.entries(delta))if(data===null)delete files[p];else files[p]=data;
    };
    const before=await page('build');
    assert.equal(before.groups.length,2);
    await sync({'Tasks/Workshop.md':'A second target\n'});
    const local=await page('refresh');
    assert.equal(local.groups.length,3);
    await sync({'Tasks/Workshop.md':null,'Other/Workshop.md':'A second target\n'});
    await sync({'Other/Workshop.md':null});
    assert.deepEqual(await page('refresh'),before);
    await sync({'Projects/Workshop.md':null});
    await page('refresh');
    await sync({'Projects/Workshop.md':'Workshop'});
    assert.deepEqual(await page('refresh'),before);
    await sync(Object.fromEntries(Array.from({length:65},(_,i)=>['Tasks/t'+i+'.md',files['Tasks/travel.md']])));
    await page('build');
    await sync({'Another.md':'Target'});
    await page('build');
  });

  test(backend+' reindexes summaries over multiple pending file changes and invalidates explicit inventories',async t=>{
    const files=load(engine);
    const db=await start(files);
    t.after(()=>db.close());
    const page=(mode,options={})=>check(engine,db,files,mode,{window:{offset:0,limit:10},...options},estimates);
    async function sync(changes){
      assert.ok((await db.sync(changes)).valid);
      for(const [path,source] of Object.entries(changes)){
        if(source===null)delete files[path];else files[path]=source;
      }
    }
    const original=await page('build');
    const a='Tasks/venue.md',b='Tasks/other.md',c='Tasks/first.md';
    await sync({[b]:files[a].replace('hours: 1.5','hours: 12')});
    await sync({[c]:files[a].replace('2027-02-05','2026-10-12'),[a]:null});
    await sync({[b]:null});
    const revised=await page('refresh');
    assert.notDeepEqual(revised.summaries,original.summaries);
    const inventory_order=(await db.query({select:['file.path']})).paths.reverse();
    await page('build',{inventory_order});
    await sync({'Unrelated.md':'Text'});
    await assert.rejects(()=>db.executeBase(estimates,{...opts,inventory_order}),/tie_order/);
    await page('build',{inventory_order:[...inventory_order,'Unrelated.md']});
    const observations={[c]:{created_ms:0,created_origin:'import_birth'}};
    await page('build',{observations});
    await sync({'Unrelated.md':null});
    await page('build',{observations});
    await sync({[estimates]:null});
    await assert.rejects(()=>db.executeBase(estimates,opts));
  });
}
