// Compare complete calls from the pinned SDK. Stock and hybrid use
// the same Connect files, replica database, SDK and transport driver.
// The two standalone configurations share one persistent Blood folder.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,statfsSync} from 'node:fs';
import {loadavg} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {folderFixture,binary} from './stdio-fixture.mjs';
import {Collection} from '../../lib/index.mjs';
import {nativeEngine} from '../../lib/node.mjs';
import {fixture} from '../../scripts/folder-fixture.mjs';

const root=resolve(import.meta.dirname,'../..');
process.chdir(root);
// Commit runs share one database between the original binary, the current
// default and the SQLite experiment. Only the Connect reference is separate.
const mode=process.argv[5];
const commits=({'--commits':'folder','--commits-events':'events','--commits-wal':'wal'})[mode];
const syncs=!!commits||mode==='--syncs';
const probe=syncs?await import('./trace-sync.mjs'):undefined;
const profile=mode==='--profile',events=commits?commits!=='folder':syncs||mode==='--events';
if(process.argv.length>(profile||syncs||events?6:5))throw Error('Expected [vault|COUNT] [ROUNDS] [WRITES] [--profile|--events|--syncs|--commits|--commits-events|--commits-wal]');
const vault=(process.argv[2]??'vault')==='vault';
const size=vault?10000:Number(process.argv[2]);
const rounds=Number(process.argv[3]??8),writes=Number(process.argv[4]??5);
if(!Number.isSafeInteger(size)||size<100||size>50000||!Number.isInteger(rounds)||rounds<4||rounds>40||rounds%4||
  !Number.isInteger(writes)||writes<3||writes>31||writes%2!==1)
  throw Error('Pass vault or 100–50000 notes, 4–40 rounds in multiples of four and 3–31 odd writes per round');
const {files,tasks}=fixture({vault,size});
const cleanup=[];
const store=()=>{
  const f=folderFixture({after:fn=>cleanup.push(fn)},files);
  return {f,ids:new Map(),revision:sdk.revisionOf(files[target])};
};
const target='tasks/tsk-000001.md';
const query={types:['task'],where:'status == "open"',limit:25,
  order_by:[{field:'title',direction:'asc'},{field:'file.path',direction:'asc'}]};
const expected=new Map();
const checkPage=(rows,folder)=>{
  assert.equal(rows.length,query.limit);
  const revision=folder.revision;
  const key=folder.comparable??revision;
  let names=expected.get(key);
  if(!names){
    const c=new Collection(nativeEngine(),{...files,[target]:folder.f.read(target)});
    names=c.query({...query,'x-blood-full-scan':true}).paths;
    expected.set(key,names);
  }
  assert.deepEqual(rows.map(row=>row.path),names);
  for(const row of rows){
    assert.equal(row.frontmatter.status,'open');
    assert.equal(row.revision,row.path===target?revision:sdk.revisionOf(files[row.path]));
    remember(folder,row);
  }
};
function remember(folder,record){
  assert.ok(record.id);
  if(!folder.ids.has(record.path))folder.ids.set(record.path,record.id);
  assert.equal(record.id,folder.ids.get(record.path));
}
function checkRecord(record,folder){
  assert.equal(record.path,target);
  assert.equal(record.revision,folder.revision);
  if(folder.title)assert.equal(record.frontmatter.title,folder.title);
  remember(folder,record);
}
const median=xs=>{
  const s=xs.toSorted((a,b)=>a-b);
  return (s[(s.length-1)>>1]+s[s.length>>1])/2;
};
const ms=start=>Number((performance.now()-start).toFixed(3));
const emit=row=>console.log(JSON.stringify(row));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const emitted=new Map();

// The migrated fixture declares on_update: dateModified = now. Compare
// every other byte between hosts. Use the full, unmodified digest for
// all guards, receipt checks, filesystem reads and reopen assertions.
function comparableRevision(text,before){
  if(!vault)return sdk.revisionOf(text);
  const m=/^dateModified: "(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)"$/m.exec(text);
  assert.ok(m,'missing on_update timestamp');
  const stamp=Date.parse(m[1]);
  assert.ok(stamp>=before-1000&&stamp<=Date.now()+1000,'on_update timestamp out of range');
  return sdk.revisionOf(text.replace(m[0],'dateModified: "<clock>"'));
}

async function visit({name,folder,binary,threads,writeCheck,commitMode},round,edits){
  const prior=commits&&name!=='rust'?probe.token(folder.f):undefined;
  const load=loadavg()[0],start=performance.now();
  const options={apply:true,binary,threads,writeCheck,commitMode};
  const tracing=syncs&&round>0&&edits>0;
  const windows=[];
  const {session,file}=tracing?await probe.openTraced(folder.f,options,root):
    {session:await folder.f.open(options)};
  const open=ms(start);
  try{
    const c=session.client;
    const get=()=>c.get({path:target});
    let row=await get();
    const first=await c.query(query);
    const throughPage=ms(start);
    checkRecord(row,folder);
    checkPage(first.records,folder);
    if(folder.last){
      const old=await c.receipt(folder.last);
      assert.equal(old.mutation,folder.last);
      assert.equal(old.status,'applied');
      assert.equal(old.state,'confirmed');
      assert.equal(old.published,'published');
      // The durable receipt can be compact. The fresh get above always
      // checks the saved bytes via the previous publication's revision.
      if(old.records)assert.equal(old.records[0].revision,folder.revision);
    }
    const pages=[],saves=[];
    for(let i=0;i<5;i++){
      const t=performance.now();
      const page=await c.query(query);
      pages.push(ms(t));
      checkPage(page.records,folder);
    }
    for(let i=0;i<edits;i++){
      const title=row.frontmatter.title==='Guard A'?'Guard B':'Guard A';
      const begin=tracing?process.hrtime.bigint():0n;
      const before=Date.now(),t=performance.now();
      const write=await c.update(row,{ifRevision:row.revision,patch:{title}},{wait:'published'});
      const publication=await write.published;
      saves.push(ms(t));
      if(tracing)windows.push([begin,process.hrtime.bigint()]);
      // Publication may precede confirmation on a fresh local replica.
      // Time to the file boundary stays independent of that packet order.
      const receipt=await write.confirmed;
      assert.equal(publication.published,'published');
      assert.equal(publication.mutation,write.mutationId);
      assert.equal(receipt.state,'confirmed');
      assert.equal(receipt.status,'applied');
      assert.equal(write.receipt.published,'published');
      assert.equal(receipt.mutation,write.mutationId);
      const text=folder.f.read(target);
      const revision=sdk.revisionOf(text);
      const comparable=comparableRevision(text,before);
      if(!emitted.has(title))emitted.set(title,comparable);
      assert.equal(comparable,emitted.get(title));
      assert.notEqual(revision,folder.revision);
      Object.assign(folder,{title,revision,comparable,last:write.mutationId});
      const records=receipt.records??publication.records;
      assert.equal(records.length,1);
      checkRecord(records[0],folder);
      if(publication.records)checkRecord(publication.records[0],folder);
      row=await get();
      checkRecord(row,folder);
    }
    const switched=folder.previous!==undefined&&folder.previous!==name;
    folder.previous=name;
    if(edits)return {type:'sample',round,name,switched,load,open,throughPage,page:median(pages),firstSave:saves[0],
      repeatedSave:edits>1?median(saves.slice(1)):null,save:median(saves),saves,pages,revision:folder.revision,
      ...(tracing?{syncs:probe.readTrace(file,windows)}:{})};
  }finally{
    await session.close();
    if(commits&&name!=='rust'){
      const current=probe.token(folder.f);
      assert.equal(current!==prior,commitMode==='sqlite'&&edits>0,'Unexpected v4 decision by '+name);
    }
  }
}

function profileSample(sample,trace){
  const [thread,...cells]=readFileSync(trace,'utf8').trim().split('\t');
  const values=cells.map(Number),n=sample.saves.length;
  assert.equal(thread,'main');
  assert.equal(values.length,15);
  assert.ok(values.every(Number.isSafeInteger));
  assert.deepEqual(values.slice(0,3),[n,n,0]);
  assert.deepEqual(values.slice(6,9),[n,n,0]);
  assert.deepEqual(values.slice(3,6),values.slice(9,12));
  const [submitNs,headNs]=values.slice(3,5);
  const [requestBytes,catalogRefs,catalogMisses]=values.slice(12);
  assert.ok(submitNs>0&&headNs>0&&requestBytes>0);
  emit({...sample,submitNs,headNs,requestBytes,catalogRefs,catalogMisses});
}

async function profilePlanner(rust,hybrid){
  // Compare complete traces to isolate the first edit without taking
  // locks or writing files on the planner's hot path.
  emit(await visit(rust,0,3));
  for(let round=1;round<=rounds;round++){
    for(const edits of round%2?[1,writes]:[writes,1]){
      const trace=join(dirname(hybrid.folder.f.stateDir),'trace-'+round+'-'+edits);
      process.env.MDBASE_PLANNER_LOG=trace;
      const sample=await visit(hybrid,round,edits);
      delete process.env.MDBASE_PLANNER_LOG;
      profileSample(sample,trace);
    }
  }
  for(const host of [rust,hybrid])await visit(host,rounds+1,0);
}

async function benchmark(){
  const connect=store(),local=profile?undefined:store();
  const config={folder:local,binary,threads:1,writeCheck:events?'events':'folder'};
  const stock={name:'rust',folder:connect,binary:join(root,'build/reference-stdio'),threads:1};
  const candidates=commits?[
    {name:'blood',...config},
    stock,
    {name:'previous',...config,binary:join(root,'build/journal-control')},
    {name:'sqlite',...config,commitMode:'sqlite'},
  ]:[
    {name:'blood',folder:local,binary,threads:1},
    stock,
    events?{name:'events',folder:local,binary,threads:1,writeCheck:'events'}:
      {name:'workers',folder:local,binary,threads:4},
    syncs?{name:'wal',folder:store(),binary,writeCheck:'events',threads:1}:
      {name:'hybrid',folder:connect,binary:join(root,'build/hybrid-stdio'),threads:1}
  ];
  const fingerprints=()=>Object.fromEntries([...candidates,{name:'engine',binary:join(root,'build/libmdbase.'+
    (process.platform==='darwin'?'dylib':'so'))}].map(({name,binary})=>[name,hash(readFileSync(binary))]));
  const digest=fingerprints();
  const fsType=statfsSync(connect.f.folder).type;
  if(local)assert.equal(fsType,statfsSync(local.f.folder).type);
  emit({type:'settings',profile,events,syncs,commits,vault,size,tasks,rounds,writes,version:process.version,
    fsType:'0x'+fsType.toString(16),start:new Date().toISOString(),sha256:digest});
  if(profile){
    await profilePlanner(candidates[1],candidates[3]);
    assert.deepEqual(fingerprints(),digest);
    assert.equal(emitted.size,2);
    emit({type:'verified',saves:3+rounds*(1+writes),opens:3+rounds*2,fullScans:expected.size});
    return;
  }
  // One complete warm-up cycle. Counterbalance position and previous
  // driver within successive rounds on the same machine.
  for(const candidate of candidates)emit(await visit(candidate,0,writes));
  if(commits){
    await probe.setMode(local.f,commits==='wal'?'wal':'delete');
  }else if(syncs){
    await probe.setMode(local.f,'delete');
    await probe.setMode(candidates[3].folder.f,'wal');
  }
  for(let round=1;round<=rounds;round++){
    for(const j of [0,1,3,2]){
      emit(await visit(candidates[(round-1+j)%4],round,writes));
    }
  }
  // Read the last successful publication through both planners.
  for(const candidate of candidates)await visit(candidate,rounds+1,0);
  assert.deepEqual(fingerprints(),digest);
  assert.equal(emitted.size,2);
  emit({type:'verified',comparableRevisions:Object.fromEntries(emitted),fullScans:expected.size,
    saves:(rounds+1)*candidates.length*writes,opens:(rounds+2)*candidates.length});
}

try{
  await benchmark();
}finally{
  for(const close of cleanup.reverse())await close();
}
