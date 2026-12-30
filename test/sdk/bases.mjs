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
  const engine=wasm?await wasmEngine(wasm):nativeEngine(binary);
  const factory=replicaFactory(wasm?(f,o)=>openWasmSession(wasm,f,o):(f,o)=>openNativeSession(f,{...o,executable:binary}));
  async function open(t,add={},ids){
    const initial={files:{...files,...add},ids};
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
