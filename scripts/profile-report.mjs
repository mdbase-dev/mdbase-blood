// Summarize the #phase stream emitted by profile-local.mjs. The local
// adapter opens a new worker for every open, including reopens. Group
// its first open and saves separately from the later reopens.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const [file,...hosts]=process.argv.slice(2);
assert(file&&hosts.length,'Usage: node scripts/profile-report.mjs phases.log native wasm');
const rows=readFileSync(file,'utf8').split('\n').filter(x=>x.startsWith('#phase '))
  .map(x=>JSON.parse(x.slice(7)));
const opens=rows.filter(([, ,name])=>name==='job:open').length;
const stride=opens/hosts.length;
assert(Number.isInteger(stride)&&stride>1,'Expected at least one reopen per host');
const jobs=new Map(),groups=new Map(),workers=new Set();
let created,host,opened=0;
function sample(id,name){
  const data=new Map();
  jobs.set(id,data);
  if(!groups.has(name))groups.set(name,[]);
  groups.get(name).push(data);
  return data;
}
for(const [id,t,name,ms] of rows){
  if(name==='creating worker'){created=t;continue;}
  if(name.startsWith('job:')){
    jobs.delete(id);
    if(name==='job:open'){
      assert(created!=null&&!workers.has(id),'Unpaired open');
      workers.add(id);
      host=hosts[Math.floor(opened/stride)];
      const first=(opened++ % stride)===0;
      sample(id,host+(first?' open':' reopen')).set('startup',t-created);
      created=null;
    }else if(name==='job:apply')sample(id,host+' save');
  }else if(jobs.has(id)){
    const data=jobs.get(id);
    data.set(name,(data.get(name)??0)+ms);
  }
}
for(const [name,samples] of groups){
  const keys=new Set(samples.flatMap(m=>[...m.keys()]));
  const stages=[...keys].map(key=>{
    const sorted=samples.map(m=>m.get(key)??0).sort((a,b)=>a-b);
    const median=(sorted[(sorted.length-1)>>1]+sorted[sorted.length>>1])/2;
    return [key,+median.toFixed(3)];
  }).sort((a,b)=>b[1]-a[1]);
  console.log(JSON.stringify({name,count:samples.length,ms:Object.fromEntries(stages)}));
}
