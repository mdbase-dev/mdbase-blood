// Change lookup literals on every request. Measure the first pass separately
// and verify all selected paths independently, including old and new keys.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {snapshot,path} from './bench-data.mjs';

const {values}=parseArgs({options:{
  dev:{type:'boolean'},size:{type:'string',default:'10000'},rounds:{type:'string',default:'24'},
  baseline:{type:'string'},backend:{type:'string',default:'both'}
}});
const size=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isInteger(size)&&size>=64&&size<=50000);
assert.ok(Number.isInteger(rounds)&&rounds>0&&rounds<size-2);
assert.ok(['native','wasm','both'].includes(values.backend));
const example=snapshot(size,false);
const title=n=>'Task '+String(n).padStart(6,'0');
const field=n=>'title == "'+title(n)+'"';
const profile='x-blood-candidates';
const now=()=>performance.now();
const round=x=>Number(x.toFixed(3));
const median=xs=>round(xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)]);
function titles(i){return [i,size-1];}

async function run(file,host,start){
  const started=now();
  const db=await start(example);
  const openMs=round(now()-started);
  const times={};
  const remember=(mode,began)=>(times[mode]??=[]).push(now()-began);
  let evaluated=0;
  async function lookup(where,expected,mode){
    const began=now();
    const answer=await db.query({where,limit:10,select:['title','status','priority'],[profile]:true});
    remember(mode,began);
    assert.equal(answer.meta.total_count,expected.length);
    assert.deepEqual(answer.paths,expected.map(path));
    const stats=answer.meta[profile];
    if(file!=='baseline'){
      assert.ok(stats?.indexed,JSON.stringify(stats));
      if(mode==='first')assert.equal(stats.mode,'build');
      if(mode==='title')assert.equal(stats.mode,'reuse');
      assert.equal(stats.evaluated,expected.length);
      evaluated+=stats.evaluated;
    }
  }
  try{
    await lookup(field(0),[0],'first');
    for(let i=1;i<=rounds;i++){
      await lookup(field(i),[i],'title');
      await lookup(titles(i).map(field).join(' || '),titles(i),'union');
      await lookup('file.path == "'+path(i)+'"',[i],'path');
      const p=path(i),name='Edited '+i;
      const began=now();
      assert.equal((await db.sync({[p]:example[p].replace('title: '+title(i),'title: '+name)})).valid,true);
      remember('edit',began);
      await lookup('title == "'+name+'"',[i],'afterEdit');
      await lookup('title == "'+title(i)+'" && priority > 0',[],'removedKey');
    }
    const medians=Object.fromEntries(Object.entries(times).map(([k,v])=>[k,median(v)]));
    console.log(JSON.stringify({host,file,size,rounds,openMs,medianMs:medians,queries:1+5*rounds,
      evaluated:file==='baseline'?undefined:evaluated}));
  }finally{await db.close();}
}
const builds=values.baseline?[['baseline',values.baseline]]:[];
builds.push(['current',values.dev?'build/dev':'build/mdbase']);
for(const [label,executable] of builds){
  if(values.backend!=='wasm')await run(label,'native',files=>openNativeSession(files,{executable}));
  if(values.backend!=='native')await run(label,'wasm',await wasmSessions(readFileSync(executable+'.wasm')));
}
