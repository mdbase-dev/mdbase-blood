// Reopen the preceding writer's folder after every edit, in alternating
// order. Give each visit its own process. Loading two hybrid addons into
// one process can resolve both to the first libmdbase.so loaded.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {hash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,realpathSync,readFileSync,readdirSync,writeFileSync,rmSync,utimesSync} from 'node:fs';
import {loadavg} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {fixture} from './folder-fixture.mjs';

// Only the hybrid runs every stage, including the native planner, in the
// current process. Its CPU time includes any worker threads in the addon.
const cpuMs=start=>{
  const {user,system}=process.cpuUsage(start);
  return +((user+system)/1e3).toFixed(3);
};
const digest=path=>hash('sha256',readFileSync(path),'hex');
const target='tasks/tsk-000001.md';
const neighbor='tasks/tsk-000002.md';
const query={types:['task'],where:'id == "tsk-000001"',limit:25,order_by:[{field:'file.path',direction:'asc'}]};
const page={...query,where:'status == "open"',order_by:[{field:'title',direction:'asc'},...query.order_by]};
const fields=['reopen','throughRead','throughLookup','throughPage','lookup','filter','save'];
const view=r=>[r.id,r.revision,r.path,r.frontmatter.title];
const log=value=>console.log(JSON.stringify(value));
const median=xs=>{
  const a=xs.toSorted((a,b)=>a-b),i=a.length>>1;
  return +((a[i]+a[(a.length-1)>>1])/2).toFixed(3);
};

// The public standalone adapter starts its own single-threaded Blood
// process from a Node worker. Linux exposes CPU nanoseconds since exec,
// separately from the time runnable but waiting to be scheduled. Measure
// only this visit's child, after the timed open and outside timed saves.
function hostCpu(){
  const found=[],exe=realpathSync('build/mdbase-local');
  for(const tid of readdirSync('/proc/self/task')){
    let children;
    try{children=readFileSync('/proc/self/task/'+tid+'/children','utf8');}
    catch(error){if(error.code==='ENOENT')continue;throw error;}
    for(const id of children.trim().split(/\s+/).filter(Boolean)){
      const root='/proc/'+id;
      if(realpathSync(root+'/exe')===exe)found.push(root);
    }
  }
  assert.equal(found.length,1,'expected one standalone process');
  const root=found[0];
  assert.equal(readdirSync(root+'/task').length,1,'expected a single-threaded host');
  return ()=>{
    const n=Number(readFileSync(root+'/schedstat','utf8').split(' ')[0])/1e6;
    assert(n>0,'expected task CPU time from Linux schedstat');
    return n;
  };
}

async function visit({directory,backend,expected,title,alternate,runs,trace,profile,writes,peer}){
  const hybrid=backend==='hybrid';
  // schedstat covers a single thread. bench-guard.py measures all
  // workers for an opt-in parallel folder check.
  if(profile)process.env.BLOOD_THREADS='1';
  if(hybrid){
    process.env.MDBASE_PLANNER_TARGET='embedded';
    process.env.MDBASE_PLANNER_LOG=trace;
    process.env.MDBASE_NATIVE=resolve('build/hybrid.node');
    writeFileSync(trace,'');
  }
  const api=hybrid?'.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js':'lib/local.mjs';
  const {Collection}=await import(pathToFileURL(resolve(api)));
  const bytes=()=> 'sha256:'+digest(join(directory,target));
  const load=+loadavg()[0].toFixed(2);
  const beforeOpen=hybrid&&process.cpuUsage();
  const start=performance.now(),db=await Collection.open(directory,hybrid?{}:{backend});
  const elapsed=()=>+(performance.now()-start).toFixed(3);
  const sample={load,reopen:elapsed()};
  if(hybrid)sample.reopenCpu=cpuMs(beforeOpen);
  let next,pageDigest,markdown;
  try{
    const clock=profile&&title?hostCpu():null;
    if(clock)sample.reopenCpu=+clock().toFixed(3);
    const record=await db.get(target);
    sample.throughRead=elapsed();
    const rows=await db.query(query);
    sample.throughLookup=elapsed();
    const firstPage=await db.query(page);
    sample.throughPage=elapsed();
    if(clock){
      sample.throughPageCpu=+clock().toFixed(3);
      sample.pageAfterOpenCpu=+(sample.throughPageCpu-sample.reopenCpu).toFixed(3);
    }
    assert.equal(rows.records.length,1);
    assert.deepEqual(view(rows.records[0]),view(record));
    if(expected)assert.deepEqual(view(record),expected,'previous write did not survive reopening');
    assert.equal(record.revision,bytes());
    if(!title)return {checked:true};
    // dateModified changes the revision of the one edited task on every
    // save. Check it above against the exact bytes left by the last writer.
    // For repeated titles compare the page with only that revision elided.
    const shape=result=>hash('sha256',JSON.stringify(result.records.map(r=>
      r.path===target?[r.id,null,r.path,r.frontmatter.title]:view(r))),'hex');
    pageDigest=shape(firstPage);
    assert.notEqual(title,record.frontmatter.title);
    const lookup=[],filter=[];
    for(let i=-4;i<runs;i++){
      const a=performance.now(),single=await db.query(query),b=performance.now();
      const many=await db.query(page),c=performance.now();
      assert.deepEqual(view(single.records[0]),view(record));
      assert.equal(shape(many),pageDigest);
      if(i>=0){lookup.push(b-a);filter.push(c-b);}
    }
    sample.lookup=median(lookup);
    sample.filter=median(filter);
    const saves=[],cpu=[];
    let updated=record;
    for(let i=0;i<writes;i++){
      const desired=i%2?alternate:title;
      assert.notEqual(desired,updated.frontmatter.title);
      const base=hybrid?process.cpuUsage():clock?.();
      const before=performance.now();
      const after=await db.update(updated,{set:{title:desired}});
      saves.push(performance.now()-before);
      if(hybrid)cpu.push(cpuMs(base));
      if(clock)cpu.push(clock()-base);
      assert.equal(after.id,record.id);
      assert.equal(after.revision,bytes());
      assert.notEqual(after.revision,updated.revision);
      assert.equal(after.frontmatter.title,desired);
      updated=after;
    }
    sample.save=+saves[0].toFixed(3);
    if(cpu.length)sample.saveCpu=+cpu[0].toFixed(3);
    if(writes>1){
      sample.repeatedSave=median(saves.slice(1));
      sample.repeatedSaveCpu=median(cpu.slice(1));
    }
    if(peer){
      const observed=await db.get(neighbor);
      assert.equal(observed.revision,peer,'reopen missed a same-time edit');
      assert.equal('sha256:'+digest(join(directory,neighbor)),peer,'save overwrote an outside edit');
    }
    next=view(updated);
    const source=readFileSync(join(directory,target),'utf8');
    markdown=hash('sha256',source.replace(/^dateModified: .*$/m,'dateModified: CLOCK'),'hex');
  }finally{await db.close();}
  if(hybrid&&process.platform==='linux'){
    const actual=process.report.getReport().sharedObjects.filter(p=>p.endsWith('/libmdbase.so'));
    assert.deepEqual(actual.map(p=>realpathSync(p)),[realpathSync('build/libmdbase.so')],
      'process did not load the planner from the selected checkout');
  }
  return {sample,previous:expected?.[3],pageDigest,next,markdown};
}

function addPlanning(sample,trace,writes){
  const entries=readFileSync(trace,'utf8').trimEnd().split('\n').filter(Boolean);
  let counters=false;
  const totals=entries.map(row=>{
    const data=row.split('\t').slice(1).map(Number);
    assert.ok(data.length===12||data.length===15,'unexpected hybrid trace format');
    if(data.length===15)counters=true;
    return data.slice(6);
  }).reduce((a,b)=>a.map((n,i)=>n+(b[i]??0)),Array(9).fill(0));
  assert.deepEqual(totals.slice(0,3),[writes,writes,0],'every edit needs a Blood submit and head');
  assert(totals[3]>0&&totals[4]>0);
  sample.planning=+((totals[3]+totals[4])/writes/1e6).toFixed(3);
  if(counters){
    assert.ok(totals[6]>0);
    assert.equal(totals[8],0,'unexpected loss of resident catalog');
    sample.saveBytes=totals[6];
    sample.catalogRefs=totals[7];
  }
}

async function run(client,message){
  const child=fork(import.meta.filename,['--visit'],{cwd:client.root,stdio:['ignore','inherit','inherit','ipc']});
  let reply;
  child.once('message',value=>{reply=value;});
  const done=once(child,'exit');
  child.send(message);
  const [code,signal]=await done;
  assert(code===0&&reply,'client '+client.index+' failed ('+(signal??code)+')');
  // The addon appends its counters on thread shutdown, just after close.
  if(message.backend==='hybrid'&&reply.sample)addPlanning(reply.sample,message.trace,message.writes);
  return reply;
}

async function compare(){
  const {positionals,values}=parseArgs({allowPositionals:true,options:{
    outside:{type:'boolean'},'standalone-cpu':{type:'boolean'},'compare-adapters':{type:'boolean'},writes:{type:'string',default:'1'},
    size:{type:'string',default:'1000'},vault:{type:'boolean'},queries:{type:'string',default:'21'},
    rounds:{type:'string',default:'8'},backend:{type:'string',default:'standalone'},
  }});
  const backend=values.backend,n=Number(values.rounds),runs=Number(values.queries);
  const profile=values['standalone-cpu']??false,writes=Number(values.writes);
  assert(Number.isSafeInteger(writes)&&writes>=1&&writes<=51&&writes%2===1,'Use an odd write count from 1 to 51');
  if(values['compare-adapters'])assert.equal(backend,'hybrid');
  if(writes>1){
    assert(profile||backend==='hybrid','Multiple edits require --standalone-cpu or hybrid');
    fields.push('repeatedSave','repeatedSaveCpu');
  }
  if(profile){
    assert(backend==='standalone'&&process.platform==='linux','--standalone-cpu requires standalone Blood on Linux');
    fields.push('reopenCpu','saveCpu','throughPageCpu','pageAfterOpenCpu');
  }
  if(values.outside)assert(backend==='standalone','--outside expects the standalone folder host');
  const shared=process.platform==='darwin'?'libmdbase.dylib':'libmdbase.so';
  const binaries={native:'mdbase',wasm:'mdbase.wasm',standalone:'mdbase-local',hybrid:shared};
  assert(Object.hasOwn(binaries,backend));
  assert(Number.isSafeInteger(n)&&n>=2&&n<=100&&n%2===0,'Use an even round count from 2 to 100');
  assert(Number.isSafeInteger(runs)&&runs>=1&&runs<=1000);
  assert.equal(positionals.length,2,'Expected two build directories');
  const roots=positionals.map(p=>realpathSync(p));
  assert.notEqual(roots[0],roots[1]);
  const clients=roots.map((root,index)=>{
    const filename=join(root,'build',binaries[backend]);
    return {index,root,filename,sha256:digest(filename)};
  });
  if(backend==='hybrid'){
    for(const client of clients)client.addon=digest(join(client.root,'build/hybrid.node'));
    if(!values['compare-adapters'])assert.equal(clients[0].addon,clients[1].addon);
    fields.push('planning','reopenCpu','saveCpu');
  }
  const {files,tasks}=fixture(values);
  const parent=process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build';
  const work=resolve(mkdtempSync(join(parent,'compare-checkouts-')));
  const directory=join(work,'notes'),trace=join(work,'calls.tsv');
  const results=[],titles=['Bench A','Bench B'],texts=new Map(),pages=new Map();
  let expected,step=0;
  async function measure(client,round){
    const title=titles[step++%2],alternate=titles[step%2];
    let peer;
    if(values.outside){
      // Replace body text without changing the length, inode or mtime.
      // Each client must observe both values over the two round orders.
      const path=join(directory,neighbor);
      assert(Object.hasOwn(files,neighbor));
      writeFileSync(path,files[neighbor]+'\nOutside edit '+title+'\n');
      utimesSync(path,1700000000,1700000000);
      peer='sha256:'+digest(path);
    }
    const {sample,next,pageDigest,previous,markdown}=await run(client,{directory,backend,expected,title,alternate,runs,trace,profile,writes,peer});
    if(texts.has(title))assert.equal(markdown,texts.get(title),'same title produced different Markdown');
    if(pages.has(previous))assert.equal(pageDigest,pages.get(previous),'query changed between opens');
    pages.set(previous,pageDigest);
    texts.set(title,markdown);
    expected=next;
    const row={type:'sample',round,index:client.index,...sample};
    log(row);
    if(round)results.push(row);
  }
  try{
    log({type:'settings',clients,backend,n,runs,writes,profile,outside:!!values.outside,tasks,files:Object.keys(files).length});
    for(const d of new Set(Object.keys(files).map(dirname)))mkdirSync(join(directory,d),{recursive:true});
    for(const [name,text] of Object.entries(files))writeFileSync(join(directory,name),text);
    // Both clients see both titles equally often. Include migration
    // and rollback on one SQLite history, plus a final read of the last edit.
    for(const c of clients)await measure(c,0);
    for(let i=1;i<=n;i++)for(const c of (i%2?clients:clients.toReversed()))await measure(c,i);
    const last=await run(clients[1],{directory,backend,expected,trace});
    assert(last.checked);
    for(const client of clients){
      assert.equal(digest(client.filename),client.sha256);
      if(client.addon)assert.equal(digest(join(client.root,'build/hybrid.node')),client.addon);
    }
    const loads=results.map(row=>row.load);
    for(const key of fields){
      const [old,next]=clients.map(({index})=>results.filter(r=>r.index===index).map(r=>r[key]));
      const delta=next.map((v,i)=>v-old[i]);
      log({type:'summary',key,old:median(old),next:median(next),pairedDelta:median(delta),
        faster:delta.filter(x=>x<0).length,n,load:[Math.min(...loads),Math.max(...loads)]});
    }
  }finally{rmSync(work,{recursive:true,force:true});}
}

if(process.send&&process.argv[2]==='--visit'){
  const [params]=await once(process,'message');
  process.send(await visit(params));
  process.disconnect();
}else await compare();
