// One session for an evolving Kanban board. Independently rebuild the
// expected order in JavaScript after each edit, outside all timed intervals.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {openNativeSession} from '../lib/node.mjs';
import {instantiate} from '../lib/wasm.mjs';
import {sessionFactory} from '../lib/session.mjs';
import {path} from './bench-data.mjs';

const {values}=parseArgs({options:{
  size:{type:'string',default:'10000'},rounds:{type:'string',default:'5'},
  dev:{type:'boolean'},candidates:{type:'boolean'},files:{type:'boolean'},binary:{type:'string'},backend:{type:'string',default:'both'}
}});
const n=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isInteger(n)&&n>=100&&n<=60000);
assert.ok(Number.isInteger(rounds)&&rounds>0&&rounds<=100);
assert.ok(['both','native','wasm'].includes(values.backend));
const executable=values.binary??(values.dev?'build/dev':'build/mdbase');
const runtime=await instantiate(readFileSync(executable+'.wasm'));
const view='Views/Live.base';
const base='filters: status == "open" && file.hasTag("task")\n'+
  'views:\n  - type: tasknotesKanban\n    name: Live\n    order: [file.name, title, priority, due, rank]\n'+
  '    sort: [{column: due, direction: ASC}, {column: rank, direction: DESC}]\n'+
  '    groupBy: {property: priority, direction: ASC}\n';
const options={candidate_scan:values.candidates,now_ms:1798556400123,timezone:'UTC',property_types:{due:'date'},row_properties:['status','priority'],'x-blood-index':true};
const day=i=>'2027-01-'+String(i%27+1).padStart(2,'0');
const render=r=>'---\ntype: task\ntitle: '+r.title+'\nstatus: '+(r.active?'open':'done')+
  '\npriority: '+r.priority+'\ndue: '+r.due+'\nrank: '+r.rank+'\ntags: [task]\n---\nBody '+r.i+'\n';
const median=list=>Number(list.toSorted((a,b)=>a-b)[Math.floor(list.length/2)].toFixed(2));
const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
async function benchmark(name,open) {
  const files={[view]:base,'_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8')};
  for(const key of ['mdbase.yaml','_types/base.md','_contracts/base.md'])files[key]=readFileSync('examples/bases/'+key,'utf8');
  const tasks=Array.from({length:n},(_,i)=>({i,title:'Note '+i,active:i%4!==0,priority:i%5+1,rank:i%7,due:day(i)}));
  for(const r of tasks)files[path(r.i)]=render(r);
  const times={open:[]},modes={},scan={tested:0,skipped:0,projected:0};
  let pages=0,verified=0;
  const a=performance.now();
  const db=await open(files);
  times.open.push(performance.now()-a);
  async function check(action,dirty=[],focus=0,removed=[]) {
    const delta=Object.fromEntries(dirty.map(r=>[path(r.i),render(r)]));
    for(const i of removed)delta[path(i)]=null;
    const changed=dirty.length||removed.length;
    const wanted=tasks.filter(r=>r.active).sort((a,b)=>(a.due<b.due?-1:a.due>b.due?1:b.rank-a.rank)||a.i-b.i);
    const offset=Math.max(0,Math.min(wanted.length-25,wanted.findIndex(x=>x.i===focus)-9));
    const started=performance.now();
    if(changed)assert.ok((await db.sync(delta)).valid);
    const call=performance.now();
    const actual=await db.executeBase(view,{...options,'x-blood-scan':true,window:{offset,limit:25}});
    const end=performance.now();
    (times[action]??=[]).push(end-started);
    if(changed)(times.sync??=[]).push(call-started);
    if(values.candidates){
      for(const k of Object.keys(scan))scan[k]+=actual['x-blood-scan'][k];
      if(action==='first')assert.equal(scan.skipped,n+1-wanted.length);
      if(action==='scroll')assert.equal(actual['x-blood-scan'].tested,0);
    }
    const mode=actual['x-blood-index'];
    modes[mode]=(modes[mode]||0)+1;
    if(!values.binary)assert.equal(mode,changed?'refresh':action==='first'?'build':'reuse',action);
    assert.equal(actual.matched,wanted.length);
    assert.equal(actual.window.total_rows,wanted.length);
    const page=wanted.slice(offset,offset+25);
    assert.deepEqual(actual.rows.map(r=>r.path),page.map(r=>path(r.i)));
    for(const [j,r] of page.entries()){
      assert.deepEqual(actual.rows[j].cells.map(c=>c.value),[String(r.i).padStart(6,'0'),r.title,r.priority,r.due,r.rank]);
      assert.equal(actual.rows[j].revision,hash(render(r)));
      assert.deepEqual(actual.row_properties[j],{types:['task'],properties:{status:'open',priority:r.priority}});
      verified++;
    }
    const groups=[],placements=[];
    const keys=Array.from(new Set(wanted.map(t=>t.priority))).sort((a,b)=>a-b);
    for(const [ordinal,key] of keys.entries()){
      const rows=[],row_ordinals=[];
      let count=0;
      for(let i=0;i<wanted.length;i++)if(wanted[i].priority===key){
        if(i>=offset&&i<offset+25){rows.push(i-offset);row_ordinals.push(count);}
        count++;
      }
      if(!rows.length)continue;
      groups.push({key,rows});
      placements.push({ordinal,total_rows:count,row_ordinals});
    }
    assert.deepEqual(actual.groups,groups);
    assert.deepEqual(actual.window.groups,placements);
    pages++;
  }
  try{
    await check('first');
    const live=i=>tasks[i%4?i:i+1];
    for(let j=0;j<rounds;j++){
      const t=live((j*8783+13)%(n-1));
      if(!t.active){t.active=true;await check('membership',[t],t.i);}
      await check('scroll',[],t.i);
      t.title='Edited '+j;
      await check('display',[t],t.i);
      t.rank=(t.rank+3)%7;
      t.due=day(j+11);
      await check('sort',[t],t.i);
      t.priority=6+j%3;
      await check('group',[t],t.i);
      const other=tasks[(j*1193+4)%n];
      other.active=!other.active;
      await check('membership',[other],other.active?other.i:t.i);
      const batch=[];
      for(let k=0;k<16;k++){
        const r=tasks[(j*4037+k*3+7)%n];
        r.priority=(k+j)%5+1;
        r.rank=(r.rank+1)%7;
        r.title='Change '+j+' item '+k;
        if(k%4===0)r.active=!r.active;
        batch.push(r);
      }
      await check('sixteen',batch,batch.find(r=>r.active)?.i);
      if(values.files){
        const added={i:n+2*j,title:'New '+j,active:true,due:day(j+4),rank:j%7,priority:j%5+1};
        tasks.push(added);
        await check('create',[added],added.i);
        const old=added.i;
        added.i++;
        await check('rename',[added],added.i,[old]);
        tasks.pop();
        await check('delete',[],t.i,[added.i]);
      }
    }
  }finally{await db.close();}
  const ms=Object.fromEntries(Object.entries(times).map(([k,v])=>[k,median(v)]));
  console.log(JSON.stringify({name,n,rounds,pages,verified,modes,scan,ms,...(name==='wasm'?{mib:runtime.e.memory.buffer.byteLength/1048576}:{})}));
}
if(values.backend!=='wasm')await benchmark('native',files=>openNativeSession(files,{executable}));
if(values.backend!=='native')await benchmark('wasm',sessionFactory(runtime));
