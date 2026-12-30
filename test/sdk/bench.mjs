import * as sdk from '@mdbase-dev/sdk/thin-client';
import assert from 'node:assert/strict';
import {loadEngine,openReplica} from '../../lib/node.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

// Same open device, same IDs, same queries, same client codecs. Omitting
// peer.plan selects the host's snapshot-only read path for comparison.
const count=Number(process.argv[2]??10000);
const reads=Number(process.argv[3]??30);
const engines=(process.env.MDBASE_SDK_BACKENDS??'wasm native').trim().split(/\s+/);
if(!Number.isSafeInteger(count)||count<1||count>100000||!Number.isSafeInteger(reads)||reads<1||reads>10000)
  throw Error('Usage: scripts/sdk-tests bench [1..100000 notes] [1..10000 reads]');
const files={},paths=[],matches=[];
for(let i=0;i<count;i++){
  const path='notes/'+String(i).padStart(6,'0')+'.md';
  paths.push(path);
  const hit=i%19===0;
  files[path]='---\ntitle: Note '+i+'\npriority: '+(i%4)+'\n---\n'+(hit?'Launch':'Read')+' [[000000]] today.\n';
  if(hit)matches.push(path);
}
const round=value=>Number(value.toFixed(2));
async function measure(engine,peer,mode){
  const start=performance.now();
  const adapter=mode==='indexed'?peer:{
    collection:peer.collection,device:peer.device,view:peer.view.bind(peer),
    submit:peer.submit.bind(peer),serialize:peer.serialize.bind(peer),witness:peer.witness.bind(peer),
  };
  const host=await openSdkHost(sdk,engine,adapter);
  let client;
  try{
    client=await host.client();
    const connectMs=round(performance.now()-start);
    async function scan(where,expected){
      const at=performance.now();
      const list=[];
      let firstPageMs,requests=0;
      const query={limit:500,order_by:[{field:'file.path',direction:'asc'}],...(where?{where}:{})};
      for await(const page of client.pages(query)){
        firstPageMs??=round(performance.now()-at);
        requests++;
        list.push(...page.records.map(row=>[row.id,row.path,row.revision]));
      }
      const scanMs=round(performance.now()-at);
      assert.deepEqual(list.map(row=>row[1]),expected);
      assert.equal(new Set(list.map(row=>row[0])).size,expected.length);
      return {list,firstPageMs,scanMs,requests};
    }
    const {list,...all}=await scan(undefined,paths);
    const {list:filtered,...search}=await scan('file.body.lower().contains("launch")',matches);
    assert.deepEqual(filtered,list.filter((_,i)=>i%19===0));
    const samples=[];
    for(let i=1;i<=reads;i++){
      const [id,path,revision]=list[(i*4877)%count];
      const at=performance.now();
      const row=await client.get(id,{include:{document:true}});
      samples.push(performance.now()-at);
      assert.equal(row.document,files[path]);
      assert.equal(row.revision,revision);
    }
    samples.sort((a,b)=>a-b);
    const medianReadMs=round(samples[Math.floor(samples.length/2)]);
    return {list,stats:{mode,connectMs,all,search,medianReadMs}};
  }finally{await client?.close();await host.close();}
}
for(const backend of engines){
  const engine=await loadEngine(backend);
  const start=performance.now();
  const peer=await openReplica({backend,device:sdk.uuidv7(),collection:sdk.uuidv7(),initial:{files}});
  try{
    const openMs=round(performance.now()-start);
    const indexed=await measure(engine,peer,'indexed');
    console.log(JSON.stringify({backend,count,reads,openMs,...indexed.stats}));
    if(process.env.MDBASE_SDK_INDEX_ONLY!=='1'){
      const fallback=await measure(engine,peer,'snapshot');
      assert.deepEqual(indexed.list,fallback.list);
      console.log(JSON.stringify({backend,count,reads,...fallback.stats}));
    }
  }finally{await peer.close();}
}
