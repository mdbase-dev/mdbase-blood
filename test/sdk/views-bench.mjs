import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine,openReplica} from '../../lib/node.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const n=Number(process.argv[2]??10000),pageSize=Number(process.argv[3]??250),viewCount=Number(process.argv[4]??48);
if(!Number.isInteger(n)||n<1||n>65536||!Number.isInteger(pageSize)||pageSize<1||pageSize>500||
   !Number.isInteger(viewCount)||viewCount<1||viewCount>500)throw Error('Usage: 1..65536 records, 1..500 rows, 1..500 views');
const backendNames=(process.env.MDBASE_SDK_BACKENDS??'wasm native').trim().split(/\s+/);
const fixture=fileURLToPath(new URL('../../examples/bases/',import.meta.url));
const files=Object.fromEntries(readdirSync(fixture,{recursive:true,withFileTypes:true})
  .filter(d=>d.isFile()&&(relative(fixture,d.parentPath).startsWith('_')||d.name==='mdbase.yaml'))
  .map(d=>[relative(fixture,join(d.parentPath,d.name)),readFileSync(join(d.parentPath,d.name),'utf8')]));
const names=[];
for(let i=0;i<n;i++){
  const title='Station '+String(i).padStart(5,'0');
  names.push(title);
  files['Tasks/'+title+'.md']='---\ntitle: '+title+'\ntags: [task]\nstatus: open\npriority: '+(i%5)+'\ndue: 2027-01-28\n---\nWater level noted along the gravel bed at the lower crossing. Check [[Map]] for the rest of the route.\n';
}
const source='filters:\n  and:\n    - file.hasTag("task")\n    - status == "open"\nviews:\n  - type: tasknotesTaskList\n    name: Survey\n    order: [title, priority, due]\n    sort:\n      - property: title\n        direction: ASC\n';
for(let i=0;i<viewCount;i++)files['Views/'+i+'.base']=source.replace('Survey','Survey '+i);
const captureTimezone='Australia/Melbourne';
const timed=since=>Number((performance.now()-since).toFixed(2));
function ok(reply){
  assert.equal(reply.kind,'success',JSON.stringify(reply.problem));
  return reply;
}
for(const backend of backendNames){
  const engine=await loadEngine(backend);
  const stats={backend,n,pageSize,viewCount};
  const start=performance.now();
  const peer=await openReplica({backend,device:sdk.uuidv7(),collection:sdk.uuidv7(),initial:{files}});
  let client,host;
  try{
    stats.openMs=timed(start);
    let listings=0,orders=0,hits=0;
    const plan=peer.plan.bind(peer);
    peer.plan=async(args,options)=>{
      if(args.op==='list_bases')listings++;
      if(args.op==='execute_base'){
        if(args.inventory_order)orders++;
        if(args['x-blood-order'])hits++;
      }
      return plan(args,options);
    };
    const opened=performance.now();
    host=await openSdkHost(sdk,engine,peer);
    client=await host.client();
    stats.connectMs=timed(opened);
    const discovered=performance.now(),views=[];
    let continuation=null;
    const listing=[];
    do{
      const at=performance.now();
      const result=ok(await client.listAppBasesViews({captureTimezone,limit:16,reportUnreadable:true,continuation}));
      assert.deepEqual(result.unreadable,[]);
      listing.push(timed(at));
      views.push(...result.views);
      continuation=result.continuation;
    }while(continuation);
    assert.equal(new Set(views.map(v=>v.path)).size,viewCount);
    stats.discoverMs=timed(discovered);
    stats.discoveryPagesMs=listing;
    const {record,ordinal,sourceRevision}=views.find(v=>v.name==='Survey 0');
    const request={record,ordinal,sourceRevision,captureTimezone,hints:new Map([['due','date']]),rowProperties:['title','priority']};
    const rows=[],paths=new Set();
    const scan=performance.now();
    let last=scan;
    const samples=[];
    for await(const reply of client.executeAppBasesPages(request,{firstPageSize:pageSize,pageSize})){
      const page=ok(reply);
      samples.push(timed(last));
      last=performance.now();
      assert.equal(page.offset,rows.length);
      assert.equal(page.changedSinceFirst,false);
      for(const row of page.rows){
        assert.equal(row.cells[0].value,row.properties.title);
        assert.equal(row.cells[1].value,row.properties.priority);
        assert.equal(row.cells[2].display,'2027-01-28');
        paths.add(row.path);rows.push(row.properties.title);
      }
    }
    stats.scanMs=timed(scan);
    stats.pages=samples.length;
    stats.firstMs=samples.shift();
    stats.medianNextMs=samples.sort((a,b)=>a-b)[Math.floor(samples.length/2)]??null;
    stats.lastSlowMs=samples.at(-1)??null;
    assert.equal(paths.size,n);
    assert.deepEqual(rows,names);
    assert.equal(listings,1);
    assert.equal(orders,1);
    assert.equal(hits,stats.pages-1);
    Object.assign(stats,{listings,orders,hits});
    console.log(JSON.stringify(stats));
  }catch(error){console.error(stats);throw error;}
  finally{await client?.close();await host?.close();await peer.close();}
}
