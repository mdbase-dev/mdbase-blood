import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {nativeEngine} from '../../lib/native.mjs';
import {wasmEngine} from '../../lib/engine.mjs';
import {openNativeSession} from '../../lib/native-session.mjs';
import {openWasmSession} from '../../lib/session.mjs';
import {replicaFactory} from '../../lib/replica-session.mjs';
import {Collection} from '../../lib/collection.mjs';
import {folderFixture} from './stdio-fixture.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const fixture=new URL('../../examples/bases/',import.meta.url);
const files=Object.fromEntries(readdirSync(fixture,{recursive:true,withFileTypes:true})
  .filter(d=>d.isFile()).map(d=>{
    const path=join(d.parentPath,d.name);
    return [relative(fileURLToPath(fixture),path),readFileSync(path,'utf8')];
  }));
const estimates='Views/Estimates.base';
const zone='Australia/Melbourne';
const options={captureTimezone:zone};
const discover={...options,limit:10};
const select=(v)=>({record:v.record,sourceRevision:v.sourceRevision,ordinal:v.ordinal,...options});
const query=v=>({...select(v),hints:new Map([['due','date']])});
function success(r){
  assert.equal(r.kind,'success',JSON.stringify(r.problem));
  return r;
}
function refusal(r,code,reason){
  assert.equal(r.kind,'refusal',JSON.stringify(r).slice(0,1000));
  assert.equal(r.problem.code,code,JSON.stringify(r.problem));
  if(reason)assert.equal(r.problem.reason,reason,JSON.stringify(r.problem));
}
const binary=fileURLToPath(new URL('../../build/'+(process.env.MDBASE_DEV?'dev':'mdbase'),import.meta.url));
for(const backend of (process.env.MDBASE_SDK_BACKENDS??'wasm native').split(' ')){
  const wasm=backend==='wasm'?await WebAssembly.compile(readFileSync(binary+'.wasm')):null;
  const engine=backend==='stdio'?null:wasm?await wasmEngine(wasm):nativeEngine(binary);
  const factory=replicaFactory(wasm?(f,o)=>openWasmSession(wasm,f,o):(f,o)=>openNativeSession(f,{...o,executable:binary}));
  async function open(t,add={},ids){
    const initial={files:{...files,...add},ids};
    if(backend==='stdio'){
      const another=async()=> (await folderFixture(t,initial.files).open({apply:true})).client;
      return {client:await another(),another};
    }
    const collection=sdk.uuidv7();
    const list=[];
    t.after(async()=>{for(const item of list.reverse())await item.close();});
    const own=item=>{list.push(item);return item;};
    const peer=own(await factory.openReplica({initial,collection,device:sdk.uuidv7()}));
    const log=own(await factory.openReplicaLog({initial,collection}));
    const host=own(await openSdkHost(sdk,engine,peer,{log}));
    const another=async()=>own(await host.client());
    const client=await another();
    return {peer,host,log,client,another};
  }
  if(backend!=='stdio')test(backend+' pages reuse a verified identity order, recover from eviction and retain capture time',async t=>{
    const {client,peer}=await open(t);
    const plan=peer.plan.bind(peer),calls=[];
    peer.plan=async(args,options)=>{
      const result=await plan({...args,'x-blood-index':true},options);
      calls.push({args,row:result.results[0]});
      return result;
    };
    const all=success(await client.listAppBasesViews({...discover,limit:1}));
    const more=success(await client.listAppBasesViews({...discover,continuation:all.continuation}));
    assert.deepEqual(all.clock,more.clock);
    assert.equal(calls.filter(c=>c.args.op==='list_bases').length,1);
    const v=all.views.concat(more.views).find(v=>v.name==='By project');
    const read=offset=>client.executeAppBases({...query(v),window:{offset,limit:1}});
    const expected=success(await client.executeAppBases(query(v))).rows;
    assert.deepEqual(success(await read(0)).rows,[expected[0]]);
    const built=calls.at(-1);
    assert.ok(Array.isArray(built.args.inventory_order));
    assert.equal(built.row['x-blood-index'],'build');
    assert.deepEqual(success(await read(1)).rows,[expected[1]]);
    const hit=calls.at(-1);
    assert.equal(hit.row['x-blood-index'],'reuse');
    assert.equal(hit.args.inventory_order,undefined);
    assert.match(hit.args['x-blood-order'],/^sha256:[0-9a-f]{64}$/);
    assert.equal(hit.args['x-blood-order'],built.row['x-blood-order']);
    const forged=await plan({...hit.args,'x-blood-order':sdk.revisionOf('unknown')});
    assert.equal(forged.results[0].error.detail,'view_inventory_expired');
    const duplicate=await plan({...hit.args,inventory_order:built.args.inventory_order});
    assert.equal(duplicate.results[0].error.detail,'view_inventory_request');
    // Another holder of the same replica is allowed to install a different order.
    const other=await plan({...built.args,inventory_order:built.args.inventory_order.toReversed()});
    assert.notEqual(other.results[0]['x-blood-order'],built.row['x-blood-order']);
    assert.deepEqual(success(await read(2)).rows,[expected[2]]);
    const [miss,retry]=calls.slice(-2);
    assert.equal(miss.row.error.detail,'view_inventory_expired');
    assert.equal(retry.row['x-blood-index'],'build');
    assert.equal(retry.args.now_ms,miss.args.now_ms);
    assert.deepEqual(retry.args.inventory_order,built.args.inventory_order);
    const tiny=await plan({op:'list_bases','x-blood-app':true,max_allocation:12,timezone:zone});
    assert.equal(tiny.results[0].error.code,'query_budget_exceeded');
  });

  if(backend!=='stdio')test(backend+' discovery keeps individual source limits while scanning a large catalog',async t=>{
    const add={};
    for(let i=0;i<100;i++)add['Tasks/other'+i+'.md']='---\nstatus: active\n---\n'+'.'.repeat(90);
    const {peer,client}=await open(t,add);
    const request={op:'list_bases','x-blood-app':true,now_ms:1767801600000,timezone:zone};
    const cold=new Collection(engine,{...files,...add});
    const read=async request=>(await peer.plan(request)).results[0];
    assert.deepEqual(await read(request),cold.plan(request).results[0]);
    assert.equal(success(await client.listAppBasesViews(discover)).views.length,3);
    const capped={...request,max_allocation:8000};
    assert.equal((await read(capped)).error.code,'query_budget_exceeded');
    assert.deepEqual(await read(capped),cold.plan(capped).results[0]);
    const path='Tasks/too-large.md';
    const large=new Collection(engine,{...files,[path]:'x'.repeat(1048577)});
    assert.equal(large.plan(request).results[0].error.detail,'base_record_bytes');
  });

  test(backend+' public discovery, pinned source bytes and ordered per-session continuation',async t=>{
    const {client,another}=await open(t);
    const all=success(await client.listAppBasesViews(discover));
    assert.equal(all.views.length,3);
    assert.equal(all.continuation,null);
    assert.deepEqual(all.unreadable,[]);
    assert.equal(all.clock.tz,zone);
    assert.match(all.clock.localDate,/^\d{4}-\d\d-\d\d$/);
    const v=all.views.find(v=>v.name==='Upcoming');
    assert.equal(v.path,estimates);
    assert.equal(v.sourceRevision,sdk.revisionOf(files[estimates]));
    assert.equal(v.viewType,'table');
    const type=(await client.describe()).types.find(t=>t.name==='obsidian_base');
    const binding=type.implements.find(i=>i.contract==='obsidian.base');
    assert.equal(v.implementations[0].implementationDigest,binding.digest);
    assert.equal(v.implementations[0].typeName,'obsidian_base');
    const source=success(await client.readAppBasesViewSource(select(v)));
    assert.deepEqual(source.view,v);
    assert.equal(source.source,files[estimates]);
    assert.equal(source.collectionRevision,all.collectionRevision);
    const request={...discover,limit:1,reportUnreadable:true};
    const first=success(await client.listAppBasesViews(request));
    assert.equal(first.continuation.length,32);
    const resume={...request,continuation:first.continuation};
    refusal(await (await another()).listAppBasesViews(resume),'conflict','view_discovery_stale');
    const second=success(await client.listAppBasesViews(resume));
    assert.deepEqual(first.clock,second.clock);
    refusal(await client.listAppBasesViews(resume),'conflict','view_discovery_stale');
    const third=success(await client.listAppBasesViews({...request,continuation:second.continuation}));
    assert.equal(third.continuation,null);
    assert.deepEqual(first.views.concat(second.views,third.views),all.views);
  });

  test(backend+' application rows preserve types, dates, projected values, unavailable cells and whole-view totals',async t=>{
    const {client}=await open(t);
    const d=success(await client.listAppBasesViews(discover));
    const v=d.views.find(v=>v.name==='Upcoming');
    const request={...query(v),rowProperties:['title','hours','absent']};
    const result=success(await client.executeAppBases(request));
    assert.equal(result.collectionRevision,d.collectionRevision);
    assert.deepEqual(result.view,v);
    assert.deepEqual(result.columns,['file["name"]','note["title"]','note["due"]','formula["minutes"]','file["ctime"]']);
    assert.deepEqual(result.rows.map(r=>r.path),['Tasks/travel.md','Tasks/speaker.md']);
    const row=result.rows[0];
    assert.deepEqual(row.types,[]);
    assert.equal(row.sourceRevision,sdk.revisionOf(files[row.path]));
    assert.deepEqual(row.properties,{title:'Book travel',hours:0.5});
    assert.deepEqual(row.cells[1],{kind:'text',value:'Book travel'});
    assert.deepEqual(row.cells[2],{kind:'date',millis:Date.parse('2027-01-28T00:00:00+11:00'),
      display:'2027-01-28',authoritativeZone:zone,dateOnly:true});
    assert.deepEqual(row.cells[3],{kind:'number',value:30});
    assert.deepEqual(row.cells[4],{kind:'unavailable',code:'view_metadata_unavailable',detail:'file_time_not_captured'});
    assert.deepEqual(result.summaries.get('hours'),{kind:'number',value:4});
    const pages=[];
    for await(const page of client.executeAppBasesPages(request,{firstPageSize:1,pageSize:1}))pages.push(success(page));
    assert.deepEqual(pages.map(p=>[p.page,p.offset,p.loaded,p.complete,p.changedSinceFirst]),
      [[0,0,1,false,false],[1,1,2,true,false]]);
    assert.deepEqual(pages.flatMap(p=>p.rows),result.rows);
    for(const p of pages)assert.deepEqual(p.summaries,result.summaries);
  });

  test(backend+' windowed groups round trip with global placement and literal link values',async t=>{
    const {client}=await open(t);
    const v=success(await client.listAppBasesViews(discover)).views.find(v=>v.name==='By project');
    const full=success(await client.executeAppBases(query(v)));
    assert.equal(full.rows.length,3);
    assert.ok(full.groups.length>1);
    assert.deepEqual(full.groups.flatMap(g=>g.rowIndices).sort(),[0,1,2]);
    for(const [offset,row] of full.rows.entries()){
      const page=success(await client.executeAppBases({...query(v),window:{offset,limit:1}}));
      assert.deepEqual(page.rows,[row]);
      assert.equal(page.window.totalMatchedRows,3);
      const placement=page.window.groupPlacements[0],group=full.groups[placement.globalGroupOrdinal];
      assert.equal(placement.totalGroupRows,group.rowIndices.length);
      assert.deepEqual(placement.rowOrdinals,[group.rowIndices.indexOf(offset)]);
      assert.deepEqual(page.groups[0],{key:group.key,rowIndices:[0]});
    }
  });

  test(backend+' a source edit invalidates a cursor, old source and execution while a fresh read sees the change',async t=>{
    const {client}=await open(t);
    const v=success(await client.listAppBasesViews(discover)).views.find(v=>v.name==='Upcoming');
    const first=success(await client.listAppBasesViews({...discover,limit:1}));
    const edited=files[estimates].replace('Upcoming','Schedule');
    const seen=await client.get(v.record,{include:{document:true}});
    assert.equal(seen.document,files[estimates]);
    const write=await client.replaceDocument(seen,edited,{ifRevision:v.sourceRevision,wait:'confirmed'});
    await write.confirmed;
    refusal(await client.listAppBasesViews({...discover,continuation:first.continuation}),'conflict','view_discovery_stale');
    refusal(await client.readAppBasesViewSource(select(v)),'conflict','view_discovery_stale');
    refusal(await client.executeAppBases(query(v)),'conflict','concurrent_modification');
    const next=success(await client.listAppBasesViews(discover));
    assert.notEqual(next.collectionRevision,first.collectionRevision);
    const updated=next.views.find(v=>v.name==='Schedule');
    assert.equal(updated.record,v.record);
    assert.equal(success(await client.readAppBasesViewSource(select(updated))).source,edited);
    assert.equal(success(await client.executeAppBases(query(updated))).view.sourceRevision,sdk.revisionOf(edited));
  });

  test(backend+' replaces a 200-row task prefix with one complete execution',async t=>{
    const count=401;
    const add={'Views/Tasks.base':[
      'filters: file.hasTag("outside")','views:','  - type: table','    name: Archive',
      '    order: [file.name, title]','    sort:','      - property: title','        direction: ASC','',
    ].join('\n')};
    const extra=Array.from({length:16},(_,i)=>'field'+i);
    for(let i=0;i<count;i++){
      const key=String(i).padStart(3,'0');
      add['Project/'+key+'.md']=['---','tags: [outside]','title: Task '+key,
        ...extra.map(f=>f+': Capture '+key),'---',''].join('\n');
    }
    const {client}=await open(t,add);
    const v=success(await client.listAppBasesViews(discover)).views.find(v=>v.name==='Archive');
    const request={...select(v),hints:new Map(),rowProperties:['title',...extra]};
    const preview=success(await client.executeAppBases({...request,window:{offset:0,limit:200}}));
    assert.equal(preview.rows.length,200);
    assert.equal(preview.window.totalMatchedRows,count);
    const full=success(await client.executeAppBases(request));
    assert.equal(full.window,undefined);
    assert.equal(full.rows.length,count);
    assert.deepEqual(full.rows.slice(0,200),preview.rows);
    assert.equal(full.rows.at(-1).path,'Project/400.md');
    assert.equal(full.rows.at(-1).cells[1].value,'Task 400');
  });

  if(backend==='stdio')test(backend+' warm pages reflect a rename, outside edits and a reopen in UUID order',async t=>{
    const f=folderFixture(t,{...files,'Views/Ties.base':[
      'filters: file.hasTag("tie")','views:','  - type: table','    name: Ties',
      '    order: [file.name, title]','    sort:','      - property: title','        direction: ASC','',
    ].join('\n')});
    const host=await f.open({apply:true});
    const c=host.client;
    const list=async client=>success(await client.listAppBasesViews(discover)).views.find(v=>v.name==='Ties');
    const view=await list(c);
    const getRows=async(client,offset=0,limit=100)=>{
      const result=success(await client.executeAppBases({...select(view),hints:new Map(),window:{offset,limit}}));
      return result.rows.map(r=>[r.record,r.path]);
    };
    const ids=[];
    for(const path of ['Tasks/z.md','Tasks/m.md','Tasks/b.md']){
      const write=await c.create({path,frontmatter:{tags:['tie'],title:'Same'}});
      ids.push([(await write.confirmed).records[0].id,path]);
    }
    ids.sort();
    assert.deepEqual(await getRows(c),ids);
    assert.deepEqual(await getRows(c,1,1),[ids[1]]);
    const before=success(await c.listAppBasesViews({...discover,limit:1}));
    await (await c.rename(await c.get(ids[1][0]),'Tasks/aa.md')).confirmed;
    ids[1][1]='Tasks/aa.md';
    assert.deepEqual(await getRows(c,1,1),[ids[1]]);
    f.write('Tasks/new.md','---\ntags: [tie]\ntitle: Same\n---\n');
    await host.refresh();
    ids.push([(await c.get({path:'Tasks/new.md'})).id,'Tasks/new.md']);
    ids.sort();
    assert.deepEqual(await getRows(c),ids);
    await host.close();
    const next=(await f.open()).client;
    refusal(await next.listAppBasesViews({...discover,continuation:before.continuation}),'conflict','view_discovery_stale');
    assert.deepEqual(await list(next),view);
    assert.deepEqual(await getRows(next),ids);
  });

  test(backend+' malformed sources are isolated on request and failed reads do not leak a partial page',async t=>{
    const path='Views/Malformed.base';
    const {client}=await open(t,{[path]:'views: []\n'});
    const bad=await client.listAppBasesViews(discover);
    refusal(bad,'invalid_request');
    const all=success(await client.listAppBasesViews({...discover,reportUnreadable:true}));
    assert.equal(all.views.length,3);
    assert.deepEqual(all.unreadable.map(v=>v.path),[path]);
    assert.equal(all.unreadable[0].sourceRevision,sdk.revisionOf('views: []\n'));
    const v=all.views.find(v=>v.name==='Upcoming');
    refusal(await client.executeAppBases({...query(v),captureTimezone:'Australia/Nowhere'}),'invalid_request','invalid_timezone');
    refusal(await client.executeAppBases({...query(v),ordinal:100}),'invalid_request','view_unsupported_construct');
    await assert.rejects(client.executeAppBases(query(v),{signal:AbortSignal.abort()}));
    success(await client.executeAppBases(query(v)));
  });
}
