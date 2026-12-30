// Measure an installed SDK over framed stdio on a single persistent folder.
// Use the migrated task fixture or short notes sharing a linked image.
import assert from 'node:assert/strict';
import {loadavg} from 'node:os';
import {resolve} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {folderFixture,binary} from './stdio-fixture.mjs';

const vault=process.argv[2]==='vault';
const count=vault?10000:Number(process.argv[2]??1000);
const rounds=Number(process.argv[3]??4);
if(!Number.isSafeInteger(count)||count<20||count>50000||!Number.isSafeInteger(rounds)||rounds<1||rounds>50)
  throw Error('Expected vault or 20–50000 notes, then 1–50 rounds');
const width=process.argv[4]===undefined?undefined:Number(process.argv[4]);
if(width!==undefined&&(![2,4].includes(width)||process.env.MDBASE_COMPARE))
  throw Error('Pass either a thread count of 2 or 4 or an MDBASE_COMPARE executable.');
const candidates=width?[['one',binary,1],['workers-'+width,binary,width]]:[['current',binary]];
if(process.env.MDBASE_COMPARE)candidates.unshift(['before',resolve(process.env.MDBASE_COMPARE)]);

const ids=new Map();
function remember(path,id){
  assert.ok(id);
  if(!ids.has(path))ids.set(path,id);
  assert.equal(id,ids.get(path));
}

function linkedNotes(){
  const files={'mdbase.yaml':'spec_version: "0.3.0"\n','Media/hill.png':Uint8Array.of(0,255,40,17,255)};
  const path=i=>'notes/'+String(i).padStart(6,'0')+'.md';
  const link='![[Media/hill.png|300]]';
  for(let i=0;i<count;i++)files[path(i)]='---\nrank: '+i+'\ntitle: Trail '+i+'\n---\n'+link+'\n';
  const query={limit:Math.min(100,Math.floor(count/2)),order_by:[{field:'rank',direction:'asc'}]};
  const options={include:{links:true,body:true}};
  return {files,query,options,target:path(7),async prepare(c,measure){
    const file=await measure('fileMs',()=>c.files.get({path:'Media/hill.png'}));
    remember('Media/hill.png',file.id);
    const expected={kind:'file',target:file.id,path:file.path};
    return {
      check(record,i=7){
        assert.equal(record.path,path(i));
        remember(record.path,record.id);
        assert.equal(record.frontmatter.rank,i);
        assert.equal(record.body,link+'\n');
        assert.deepEqual(record.links.map(l=>l.resolution),[expected]);
      },
      async follow(){
        const lookup=await measure('resolveMs',()=>c.resolveLinks(path(7),['[[Media/hill.png]]']));
        assert.deepEqual(lookup.resolutions,[expected]);
      }
    };
  }};
}

async function taskVault(){
  const {fixture}=await import('../../scripts/folder-fixture.mjs');
  const {nativeEngine}=await import('../../lib/node.mjs');
  const {Collection}=await import('../../lib/index.mjs');
  const {files}=fixture({vault:true});
  const target='tasks/tsk-000001.md';
  const query={types:['task'],where:'status == "open"',limit:25,
    order_by:[{field:'title',direction:'asc'},{field:'file.path',direction:'asc'}]};
  const ordered=new Collection(nativeEngine(),files).query({...query,limit:query.limit*2,'x-blood-full-scan':true}).paths;
  assert.equal(ordered.length,query.limit*2);
  return {files,query,options:{},target,prepare(){
    return {check(record,i){
      assert.equal(record.path,i===undefined?target:ordered[i]);
      remember(record.path,record.id);
      assert.equal(record.revision,sdk.revisionOf(files[record.path]));
      if(i!==undefined)assert.equal(record.frontmatter.status,'open');
    }};
  }};
}

const profile=vault?await taskVault():linkedNotes();
const median=xs=>{
  const sorted=xs.toSorted((a,b)=>a-b);
  return (sorted[(sorted.length-1)>>1]+sorted[sorted.length>>1])/2;
};
async function visit(f,label,binary,round,threads){
  const start=performance.now();
  const s=await f.open({binary,threads});
  const metrics={openMs:[performance.now()-start]};
  const measure=async(key,fn)=>{
    const from=performance.now();
    const result=await fn();
    (metrics[key]??=[]).push(performance.now()-from);
    return result;
  };
  try{
    const {client:c}=s;
    const {query,options,target}=profile;
    const {check,follow}=await profile.prepare(c,measure);
    const get=()=>c.get({path:target},options);
    check(await measure('firstGetMs',get));
    const first=await measure('firstPageMs',()=>c.query(query,options));
    metrics.throughPageMs=[performance.now()-start];
    assert.equal(first.records.length,query.limit);
    first.records.forEach(check);
    assert.ok(first.cursor);
    for(let i=0;i<7;i++){
      check(await measure('getMs',get));
      const page=await measure('nextPageMs',()=>c.query({...query,cursor:first.cursor},options));
      assert.equal(page.records.length,query.limit);
      page.records.forEach((r,j)=>check(r,j+query.limit));
      if(follow)await follow();
    }
    return {round,label,fixture:vault?'vault':'linked',count,load1:loadavg()[0],...Object.fromEntries(Object.entries(metrics).map(
      ([name,samples])=>[name,Number(median(samples).toFixed(3))]))};
  }finally{await s.close()}
}
const cleanup=[];
try{
  const f=folderFixture({after:fn=>cleanup.push(fn)},profile.files);
  let header=false;
  if(width)for(const [name,bin,threads] of candidates)await visit(f,name,bin,0,threads);
  for(let i=0;i<rounds;i++){
    for(const [name,bin,threads] of i%2?candidates.toReversed():candidates){
      const row=await visit(f,name,bin,i+1,threads);
      if(!header)console.log(Object.keys(row).join(','));
      header=true;
      console.log(Object.values(row).join(','));
    }
  }
}finally{for(const fn of cleanup)await fn()}
