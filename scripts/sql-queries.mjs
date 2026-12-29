// Compare a private SQLite session on both targets to an independent cold
// Blood load and Connect's evaluator. Reopen the reference at every step.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {openIndexedSession} from '../lib/indexed.mjs';
import {nativeEngine,stringify} from '../lib/node.mjs';
import {instant,seed,rustBatch,comparable} from './rust-collection.mjs';
import {snapshot,path} from './bench-data.mjs';
const executable=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const fresh=nativeEngine(executable);
const files=snapshot(0,false),mtimes={};
const type=files['_types/task.md'].replace('    properties:',[
  '    properties:',
  '      local: {type: string, format: local-date-time}',
  '      code: {type: string}',
  '      actual.date: {format: date-time}'
].join('\n'));
const memo=type.replaceAll('task','Memo').replace('format: date}', 'format: time}').replace('priority: 3','priority: 1');
files['_types/task.md']=type;
files['_types/memo.md']=memo;
let state=9862;
function random(n){state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state*n/4294967296);}
const times=[-62135596800001,-62135596800000,-991,-1,0,1,254,789,991,1767225600000,1767225600999,
  253402300799999,253402300800000,9223372036854775807n,-9223372036854775808n,null];
const data=['null','0','-9223372036854775808','1','2','1.25','-4.5','9007199254740992','9007199254740993',
  '9223372036854775807','true','false','"é"','"é"','"literal"','"000"','[]','[1]','{}','{a: 2}',undefined];
const days=['2027-02-10','3000-06-11','1990-05-10','1900-03-17','2024-02-29','2025-02-29','2026-11-01','null'];
const locals=['2026-10-04T02:25:00','2026-04-05T02:25:00','2026-05-09T00:01:00.123456789','2024-03-10T01:48','2024-03-10T06:30:00Z','bad'];
function record(id,turn){
  const i=id+turn*7;
  const mixed=data[i%data.length];
  return ['---',['type: task','type: Memo','type: task','type: Other','type: task','types: [task, Memo]','','type: task'][i%8],
    'title: Entry '+id+' '+turn,'code: Q'+i%3,i%3?'priority: '+(1+i%5):'',
    i%5?'status: '+(i%3?'open':'done'):'',
    mixed?'points: '+mixed:'','active: '+(i%3===0),
    'tags: '+(['[a]','[a, b]','[b]','[]','null'][i%5]),'other: {key: '+i+'}',
    'due: '+days[i%days.length],'local: '+locals[i%locals.length],
    'actual.date: 2001-03-02T22:33:44+05:30',
    'created: '+(i%5===0?'invalid':'2027-01-03T00:34:56.'+(120+i)+'-06:00'),
    'wide: '+(i%14===0&&turn<12?'x'.repeat(400):'small'),
    '---',['test Übersetzung Straße','μήλα Café','text #DESIGN 🚀','Σός σς İi','out\0here','New York','éàä','ẞ','ΞΕΝΟΣ project'][i%9],
    'Related [['+path(i%32).slice(0,-3)+']]',''].join('\n');
}
for(let i=0;i<48;i++){
  files[path(i)]=record(i,0);
  if(i%3)mtimes[path(i)]=times[i%times.length];
}
files['é.md']='untyped';
files['貓.md']='---\ntitle: Cat\n---\n';
files['😺.md']='---\ntitle: Cat\n---\n';
const index={fields:['status','title','priority','points','active','due','created','local','tags','type','code','other','actual.date','wide'],max_bytes:72};
const opts={index,mtimes,now:()=>instant,seed:()=>seed};
const native=await openIndexedSession(files,{...opts,backend:'native',executable});
const guest=await openIndexedSession(files,{...opts,wasm});
const filters=[
  undefined,'true','false','status == "open"','"open" == status','status != "open"','status in ["done","open"]',
  'code == "Q1" && active != true','!(active != false)','active in [false,true]','points == null',
  'points == 9007199254740993','9007199254740992 == points','points in [null, true, "é", -4.5, 1]',
  'status < "open"','priority >= 2','priority >= 2 && priority <= 4','priority < 3 || status == "done"',
  'priority != null','title >= "Entry 1" && title < "Entry 2"','record.title == "Entry 1 0"',
  'file.path == "é.md"','file.path >= "Tasks/000005.md"','"Tasks/000027.md" >= file.path',
  'file.path != 42','file.path in ["貓.md","😺.md",42]','file.path == "no" || true',
  'file.body.lower().contains("straße")','file.body.lower().contains("new york")',
  'file.body.lower().contains("café")','file.body.lower().contains("here") || status == null',
  'has(file.mtime)','!has(file.mtime)','has(file.mtime) && priority >= 2','file.mtime < now()',
  'record["actual.date"] == "2001-03-02T22:33:44+05:30"','created == "2027-01-03T00:34:56.123-06:00"',
  'local == "2026-10-04T02:25:00"','due == "2024-02-29"','due == null',
  'wide == "small"','points > 4','record.priority in [1,2,3]','record.status == "open" && false',
  'record.code in []','other.key > 2','raw.priority == 2','priority * 2 > 5','tags.size() == 1',
  'file.body.contains("Cat")','unseen == null','code.startsWith("Q")','has(record.title) && title < "Entry 2"',
  'status == "done" || (active && code == "Q1")','!(status == "open")','priority in [1,1.0,2,2.0,-31]'
];
const orderKeys=[undefined,'title','points','status','active','priority','due','local','created','tags','other','wide','file.path','file.mtime'];
const typeFilters=[undefined,['task'],['TASK'],['Memo'],['task','Memo'],['Missing'],[]];
const selects=[['title','priority','file.path'],['file.mtime','points','types'],['due','local','created','file.name'],
  ['status','types','raw.priority','file.body'],['other.key','tags','file.folder'],['title','code','priority','file.mtime']];
let edits=0,moves=0,refused=0,queries=0,returned=0,diagnostics=0,counted=0;
const reasons={},diffs=[];
const stats=()=>({projected:native.stats().projected,rebuilds:native.stats().rebuilds,patches:native.stats().patches,hydrated:native.stats().hydrated});
function normalize(input){
  const value=comparable(input,'query');
  value.diagnostics.sort((a,b)=>(a.path??'')<(b.path??'')?-1:(a.path??'')>(b.path??'')?1:0);
  return value;
}
function paged(result,q){
  const n=result.results.length,start=q.offset??0;
  const rows=result.results.slice(start,q.limit===undefined?undefined:start+q.limit);
  return {valid:true,diagnostics:result.diagnostics,results:rows,paths:rows.map(r=>r.path),
    meta:{total_count:n,has_more:start+rows.length<n},body_returned:false};
}
function diff(detail,actual,expected){
  if(diffs.length<16&&!isDeepStrictEqual(actual,expected)){
    const i=actual.results?.findIndex((a,i)=>!isDeepStrictEqual(a,expected.results?.[i]));
    diffs.push({detail,first:i,actual,expected});
  }
}
try{
  for(let turn=0;turn<48;turn++){
    if(turn){
      const changes={},timesDelta={};
      for(let j=0;j<3;j++){
        const id=random(54);
        changes[path(id)]=record(id,turn);
      }
      if(turn%3===0){
        const from=Object.keys(files).filter(k=>k.startsWith('Tasks/')&&!Object.hasOwn(changes,k)).at(-1);
        changes['Moved/'+turn+' 📝.md']=files[from];
        changes[from]=null;moves++;
      }
      if(turn%5===0)changes['Moved/'+(turn-2)+' 📝.md']=null;
      for(let i=0;i<4;i++)timesDelta[path(random(50))]=times[random(times.length)];
      if(turn%7===0)changes['_types/task.md']=type.replace('priority: 3','priority: '+(1+turn%5));
      if(turn%10===0)changes['mdbase.yaml']='spec_version: "0.3.0"\nsettings: {timezone: '+(turn%20?'Australia/Melbourne':'UTC')+'}\n';
      if(turn%11===0){
        const old=stats();
        const bad={'mdbase.yaml':'spec_version: "unsupported"\n'};
        assert.equal((await native.sync(bad)).valid,false);
        assert.equal((await guest.sync(bad)).valid,false);
        assert.deepEqual(stats(),old);refused++;
      }
      const result=await native.sync(changes,{mtimes:timesDelta});
      assert.deepEqual(result,await guest.sync(changes,{mtimes:timesDelta}));
      assert.ok(result.valid);
      // This is the independent file inventory, not a copy of either index.
      for(const [k,v] of Object.entries(changes)){
        if(v!==files[k])delete mtimes[k];
        if(v===null)delete files[k];else files[k]=v;
        edits++;
      }
      for(const [k,v] of Object.entries(timesDelta)){
        if(v===null||!Object.hasOwn(files,k))delete mtimes[k];else mtimes[k]=v;
      }
    }
    const ops=filters.map((where,i)=>{
      const field=orderKeys[(i+turn)%orderKeys.length];
      const order_by=field?[{field,direction:(i+turn*3)%3?'asc':'desc'}]:undefined;
      if(order_by&&i%4===2)order_by.push({field:'priority',direction:'desc'});
      const types=typeFilters[(i+3*turn)%typeFilters.length];
      const q={op:'query',clock:instant,where,types,order_by,select:selects[(i+turn)%selects.length]};
      if(i%11===0)q.offset=100;
      else if(i%2===0)q.offset=random(6);
      if(i%5)q.limit=[0,1,3,7,14,40][random(6)];
      if(i===filters.length-1)q.select=['title',{name:'two',expr:'priority * 2'}];
      return q;
    });
    const request={op:'collection',files,mtimes,operations:ops};
    const base=fresh(request);
    const [rust]=rustBatch([{...request,operations:ops.map(q=>({...q,op:'timed_query'}))}]);
    for(const [i,op] of ops.entries()){
      const a=await native.query(op),b=await guest.query(op);
      const reason=native.stats().last;
      const detail={turn,i,op,reason};
      assert.equal(reason,guest.stats().last);
      assert.equal(native.stats().invalidations,0,JSON.stringify(native.stats()));
      assert.equal(guest.stats().invalidations,0);
      diff({...detail,source:'wasm'},b,a);
      diff({...detail,source:'cold'},a,base.results[i]);
      diff({...detail,source:'rust'},normalize(a),normalize(paged(rust.results[i],op)));
      reasons[reason]=(reasons[reason]??0)+1;
      returned+=a.results.length;
      counted+=a.meta.total_count;
      diagnostics+=a.diagnostics.length;
      queries++;
    }
    if(diffs.length>=16)break;
  }
  console.log({queries,returned,counted,diagnostics,moves,edits,refused,reasons,...stats(),differences:diffs.length});
  if(diffs.length){
    writeFileSync('build/sql-queries-diffs.json',stringify(diffs));
    throw Error('Indexed result mismatch, see build/sql-queries-diffs.json');
  }
  assert.ok(reasons.sqlite>=1300);
  assert.ok(reasons.coverage>0&&reasons.column>0&&reasons.expression>0);
  assert.ok(native.stats().rebuilds>=8&&native.stats().patches>=30);
  assert.deepEqual(native.stats(),guest.stats());
}finally{await native.close();await guest.close();}
