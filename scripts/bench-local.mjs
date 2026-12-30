// Time actual public API operations on a fresh copy of the same collection.
// The source fixture is read-only. All scans, writes, reopen and alias
// checks run in a disposable directory, including Connect's own database.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {loadavg} from 'node:os';
import {parseArgs} from 'node:util';
import {Collection} from 'mdbase-blood/local';
import {nativeEngine,openDirectory,migrationPlan,nextFiles} from 'mdbase-blood/node';

const {values}=parseArgs({options:{
  vault:{type:'boolean'},targets:{type:'boolean'},reference:{type:'boolean'},backend:{type:'string'},
  reopens:{type:'string',default:'1'},samples:{type:'boolean'},
  'query-runs':{type:'string'},warmups:{type:'string',default:'0'},
  size:{type:'string',default:'1000'},runs:{type:'string',default:'5'},
}});
const privateFolder=process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build';
const runs=Number(values.runs),reopens=Number(values.reopens);
const queryRuns=Number(values['query-runs']??runs),warmups=Number(values.warmups);
assert.ok(Number.isSafeInteger(queryRuns)&&queryRuns>0&&queryRuns<=1000);
assert.ok(Number.isSafeInteger(warmups)&&warmups>=0&&warmups<=1000);
assert.ok(Number.isSafeInteger(reopens)&&reopens>0&&reopens<=100);
const load=()=>loadavg().map(n=>+n.toFixed(2));
assert.ok(Number.isSafeInteger(runs)&&runs>0&&runs<=100);
const digest=text=>createHash('sha256').update(text).digest('hex');
const path='tasks/tsk-000001.md',second='tasks/tsk-000002.md';
function fixture() {
  if(values.vault) {
    const engine=nativeEngine();
    const root=process.env.MDBASE_TEST_VAULT??'../mdbase-test-vault';
    const summary=JSON.parse(readFileSync(join(root,'VAULT_SUMMARY.json')));
    assert.deepEqual([summary.seed,summary.total_content_notes,summary.type_files],[20260224,10000,17]);
    const files=openDirectory(engine,root).files;
    const options={replace_random:'uuid'};
    const review=migrationPlan(engine,files,options);
    assert.equal(review.valid,true);
    const plan=migrationPlan(engine,files,{...options,mode:'apply',review});
    assert.equal(plan.valid,true);
    const upgraded=nextFiles(files,plan);
    // Skip the backup and fixture metadata when building the disposable copies.
    const data=Object.fromEntries(Object.entries(upgraded).filter(([k])=>k==='mdbase.yaml'||k.endsWith('.md')));
    assert.equal(Object.keys(data).length,10018);
    return {files:data,tasks:4200};
  }
  const tasks=Number(values.size);
  assert.ok(Number.isSafeInteger(tasks)&&tasks>=2&&tasks<=50000);
  const files={
    'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n',
    '_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8').split('lifecycle:\n')[0]+'---\n',
  };
  for(let n=1;n<=tasks;n++){
    const id='tsk-'+String(n).padStart(6,'0');
    const status=n%4===0?'done':'open';
    files['tasks/'+id+'.md']='---\ntype: task\nid: '+id+'\ntitle: Task '+n+'\nstatus: '+status+'\n---\n# Heading\n\nSee [[Intro]].\n';
  }
  return {files,tasks};
}
const {files,tasks}=fixture();
const targets=values.backend?[values.backend]:values.reference?['native','wasm','rust']:['native','wasm'];
const common=new Map();
const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)];
console.log('Fixture',values.vault?'migrated':'synthetic',Object.keys(files).length,'files,',tasks,'tasks,',runs,'samples');
for(const backend of targets) {
  assert.ok(['native','wasm','standalone','rust','hybrid','hybrid-control'].includes(backend));
  let api=Collection,options={backend,writeCheck:values.targets?'targets':'folder'};
  const hybrid=backend.startsWith('hybrid');
  let trace;
  if(hybrid){
    trace=resolve(mkdtempSync(join(privateFolder,'folder-plan-')));
    process.env.MDBASE_PLANNER_TARGET=backend==='hybrid'?'embedded':'rust';
    process.env.MDBASE_PLANNER_LOG=join(trace,'calls.tsv');
    writeFileSync(process.env.MDBASE_PLANNER_LOG,'');
  }
  if(backend==='rust'||hybrid) {
    process.env.MDBASE_NATIVE=resolve(hybrid?'build/hybrid.node':'.reference/node/rust.node');
    api=(await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js')).Collection;
    options={};
  }
  const root=resolve(mkdtempSync(join(privateFolder,'folder-bench-')));
  const output={},measurements={};
  const loads=[load()];
  const proofs=[];
  function calls(){
    const rows=readFileSync(process.env.MDBASE_PLANNER_LOG,'utf8').trim().split('\n').filter(Boolean);
    const totals=Array(12).fill(0);
    for(const row of rows){
      const cells=row.split('\t').slice(-12).map(Number);
      assert.equal(cells.length,totals.length);
      cells.forEach((n,i)=>totals[i]+=n);
    }
    return totals;
  }
  const write=(name,source)=>writeFileSync(join(root,name),source);
  const read=name=>readFileSync(join(root,name),'utf8');
  function compare(key,value){
    const repr=JSON.stringify(value);
    proofs.push([key,digest(repr)]);
    if(common.has(key))assert.equal(digest(repr),digest(common.get(key)),backend+' '+key+' '+repr.slice(0,152));
    else common.set(key,repr);
  }
  async function time(key,f,n=1) {
    let result;
    const samples=[];
    for(let i=0;i<n;i++){
      const start=performance.now();
      result=await f(i);
      samples.push(performance.now()-start);
    }
    measurements[key]=samples.map(n=>+n.toFixed(3));
    loads.push(load());
    output[key]=Number(median(samples).toFixed(3));
    console.log(backend,key,output[key],'ms');
    return result;
  }
  let db;
  try {
    const folders=new Set(Object.keys(files).map(k=>dirname(k)));
    for(const dir of folders)mkdirSync(join(root,dir),{recursive:true});
    for(const [name,text] of Object.entries(files))write(name,text);
    const open=()=>api.open(root,options);
    db=await time('open',open);
    const first=await db.get(path);
    assert.ok(first,backend+' missing first record');
    const query={types:['task'],limit:25,order_by:[{field:'file.path',direction:'asc'}]};
    const one={...query,where:'id == "tsk-000001"'};
    const subset={...query,where:'status == "open"',order_by:[{field:'title',direction:'asc'},...query.order_by]};
    const page=q=>db.query(q);
    const shape=p=>[p.complete,p.records.map(r=>[r.path,r.revision,r.frontmatter.title]),p.issues];
    assert.equal((await db.get(first)).id,first.id);
    await page(one);
    await page(subset);
    // After the first broad query a previously selective cold lookup may
    // still need a secondary index. Keep that cost visible by default.
    for(let i=0;i<warmups;i++){
      assert.equal((await page(one)).records.length,1);
      await page(subset);
    }
    compare('read',(await time('read',()=>db.get(first),runs)).revision);
    const single=await time('lookup',()=>page(one),queryRuns);
    assert.equal(single.records.length,1);
    compare('lookup',shape(single));
    compare('filter',shape(await time('filter',()=>page(subset),queryRuns)));
    await time('unchanged',()=>db.rescan(),runs);
    const before=Date.now();
    const updated=await time('save',i=>db.update(first,{set:{title:'Via API '+i}}),runs);
    const edited=read(path);
    assert.equal(updated.revision,'sha256:'+digest(edited));
    if(values.vault) {
      const stamp=Date.parse(updated.frontmatter.dateModified);
      assert.ok(stamp>=before-1000 && stamp<=Date.now()+1000,'missing write time');
    }
    compare('edit',edited.replace(/^dateModified: .*$/m,'dateModified: CLOCK'));
    assert.equal(updated.id,first.id);
    let prior=await db.get(second);
    const external=read(second);
    for(let i=0;i<runs;i++) {
      write(second,external+'\nExternal edit '+i+'\n');
      const started=performance.now();
      await db.rescan();
      const elapsed=performance.now()-started;
      (output.samples??=[]).push(elapsed);
      const record=await db.get(prior);
      assert.equal(record?.id,prior.id);
      assert.notEqual(record.revision,prior.revision);
      assert.match(record.body,/External edit/);
      prior=record;
    }
    measurements.changed=output.samples.map(n=>+n.toFixed(3));
    output.changed=Number(median(output.samples).toFixed(3));
    delete output.samples;
    console.log(backend,'changed',output.changed,'ms');
    compare('outside',prior.revision);
    await db.close();
    if(hybrid){
      // The Node addon acknowledges close just before dropping thread-local
      // state. Wait for its single append outside all timed intervals.
      const until=performance.now()+5000;
      let counted=calls();
      while(counted[7]<runs&&performance.now()<until){
        await new Promise(resolve=>setTimeout(resolve,10));
        counted=calls();
      }
      const [submit,head,recovery,submitNs,headNs,recoveryNs,saveSubmit,saveHead,saveRecovery,
        saveSubmitNs,saveHeadNs,saveRecoveryNs]=counted;
      assert.deepEqual([saveSubmit,saveHead,saveRecovery],[runs,runs,0],'each title edit must be planned at both stages');
      assert.ok(submit>=runs && head>=runs,'missing hybrid calls '+JSON.stringify(calls()));
      if(backend==='hybrid')assert.ok(saveSubmitNs>0&&saveHeadNs>0,'Blood was never called');
      else assert.equal(submitNs+headNs+recoveryNs,0);
      output.planner={submit,head,recovery,submitNs,headNs,recoveryNs,saveSubmit,saveHead,saveRecovery,
        saveSubmitNs,saveHeadNs,saveRecoveryNs};
    }
    const reopen=[],firstRead=[],firstQuery=[],broadQuery=[];
    let reopenedPage;
    for(let i=0;i<reopens;i++){
      const started=performance.now();
      db=await open();
      reopen.push(performance.now()-started);
      const justRead=await db.get(path);
      firstRead.push(performance.now()-started);
      assert.equal(justRead.revision,updated.revision);
      const justQueried=await db.query(one);
      firstQuery.push(performance.now()-started);
      assert.equal(justQueried.records[0].revision,updated.revision);
      const firstPage=await db.query(subset);
      broadQuery.push(performance.now()-started);
      if(!i)compare('broad',shape(firstPage));
      else assert.deepEqual(shape(firstPage),reopenedPage);
      reopenedPage=shape(firstPage);
      assert.equal((await db.get(second)).revision,prior.revision);
      if(i+1<reopens)await db.close();
    }
    output.reopen=+median(reopen).toFixed(3);
    measurements.reopen=reopen.map(n=>+n.toFixed(3));
    for(const [k,times] of Object.entries({reopenToRead:firstRead,reopenToQuery:firstQuery,reopenToPage:broadQuery})){
      output[k]=+median(times).toFixed(3);
      measurements[k]=times.map(n=>+n.toFixed(3));
    }
    console.log(backend,'reopen',output.reopen,'ms');
    assert.equal((await db.get(path)).id,first.id);
    assert.equal((await db.get(second)).id,prior.id);
    const reopened=await db.query(one);
    assert.equal(reopened.records[0].revision,updated.revision);
    compare('reopen',reopened.records.map(r=>[r.path,r.frontmatter.title]));
    const count=await db.query({...query,limit:2,offset:tasks-1});
    assert.equal(count.records.length,1,backend+' task count differs');
    compare('last',shape(count));
    if(values.samples)Object.assign(output,{loads:[...loads,load()],measurements,proof:digest(JSON.stringify(proofs))});
    console.log(JSON.stringify({backend,writeCheck:options.writeCheck,...output}));
  } finally {
    try { await db?.close(); }
    finally {
      rmSync(root,{recursive:true,force:true});
      if(trace)rmSync(trace,{recursive:true,force:true});
    }
  }
}
