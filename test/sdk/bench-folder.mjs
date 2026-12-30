// Measure the editor's actual transport and file API. Both versions open the
// same folder and see the same records, stable IDs and attachment namespace.
import assert from 'node:assert/strict';
import {loadavg} from 'node:os';
import {resolve} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {folderFixture,binary} from './stdio-fixture.mjs';

const count=Number(process.argv[2]??1000);
const rounds=Number(process.argv[3]??4);
if(!Number.isSafeInteger(count)||count<20||count>50000||!Number.isSafeInteger(rounds)||rounds<1||rounds>50)
  throw Error('Expected 20–50000 notes and 1–50 rounds');
const candidates=[['current',binary]];
if(process.env.MDBASE_COMPARE)candidates.unshift(['before',resolve(process.env.MDBASE_COMPARE)]);
const cleanup=[];
const fixture={'mdbase.yaml':'spec_version: "0.3.0"\n','Media/hill.png':Uint8Array.of(0,255,40,17,255)};
const path=i=>'notes/'+String(i).padStart(6,'0')+'.md';
const link='![[Media/hill.png|300]]';
for(let i=0;i<count;i++)fixture[path(i)]='---\nrank: '+i+'\ntitle: Trail '+i+'\n---\n'+link+'\n';
const median=xs=>{
  const sorted=xs.toSorted((a,b)=>a-b);
  return (sorted[(sorted.length-1)>>1]+sorted[sorted.length>>1])/2;
};
const options={include:{links:true,body:true}};
const query={limit:Math.min(100,Math.floor(count/2)),order_by:[{field:'rank',direction:'asc'}]};
async function visit(f,label,binary,round){
  const s=await f.open({binary});
  const metrics={};
  const measure=async(key,fn)=>{
    const start=performance.now();
    const result=await fn();
    (metrics[key]??=[]).push(performance.now()-start);
    return result;
  };
  try{
    const {client:c}=s;
    const file=await c.files.get({path:'Media/hill.png'});
    const expected={kind:'file',target:file.id,path:file.path};
    const get=()=>c.get({path:path(7)},options);
    const check=(record,i)=>{
      assert.equal(record.path,path(i));
      assert.equal(record.body,link+'\n');
      assert.deepEqual(record.links.map(l=>l.resolution),[expected]);
    };
    check(await measure('firstGetMs',get),7);
    const first=await measure('firstPageMs',()=>c.query(query,options));
    assert.equal(first.records.length,query.limit);
    first.records.forEach(check);
    assert.ok(first.cursor);
    for(let i=0;i<7;i++){
      check(await measure('getMs',get),7);
      const page=await measure('nextPageMs',()=>c.query({...query,cursor:first.cursor},options));
      assert.equal(page.records.length,query.limit);
      page.records.forEach((r,j)=>check(r,j+query.limit));
      const lookup=await measure('resolveMs',()=>c.resolveLinks(path(7),['[[Media/hill.png]]']));
      assert.deepEqual(lookup.resolutions,[expected]);
    }
    return {round,label,count,load1:loadavg()[0],...Object.fromEntries(Object.entries(metrics).map(
      ([name,samples])=>[name,Number(median(samples).toFixed(3))]))};
  }finally{await s.close()}
}
try{
  const f=folderFixture({after:fn=>cleanup.push(fn)},fixture);
  let header=false;
  for(let i=0;i<rounds;i++){
    for(const [name,bin] of i%2?candidates.toReversed():candidates){
      const row=await visit(f,name,bin,i+1);
      if(!header)console.log(Object.keys(row).join(','));
      header=true;
      console.log(Object.values(row).join(','));
    }
  }
}finally{for(const fn of cleanup)await fn()}
