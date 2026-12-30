// Time actual public API operations on a fresh copy of the same collection.
// The source fixture is read-only. All scans, writes, reopen and alias
// checks run in a disposable directory, including Connect's own database.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {Collection} from 'mdbase-blood/local';
import {nativeEngine,openDirectory,migrationPlan,nextFiles} from 'mdbase-blood/node';

const {values}=parseArgs({options:{
  vault:{type:'boolean'},targets:{type:'boolean'},reference:{type:'boolean'},backend:{type:'string'},
  size:{type:'string',default:'1000'},runs:{type:'string',default:'5'},
}});
const privateFolder=process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build';
const runs=Number(values.runs);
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
  assert.ok(['native','wasm','standalone','rust'].includes(backend));
  let api=Collection,options={backend,writeCheck:values.targets?'targets':'folder'};
  if(backend==='rust') {
    process.env.MDBASE_NATIVE=resolve('.reference/node/rust.node');
    api=(await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js')).Collection;
    options={};
  }
  const root=resolve(mkdtempSync(join(privateFolder,'folder-bench-')));
  const output={};
  const write=(name,source)=>writeFileSync(join(root,name),source);
  const read=name=>readFileSync(join(root,name),'utf8');
  function compare(key,value){
    const repr=JSON.stringify(value);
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
    compare('read',(await time('read',()=>db.get(first),runs)).revision);
    const single=await time('lookup',()=>page(one),runs);
    assert.equal(single.records.length,1);
    compare('lookup',shape(single));
    compare('filter',shape(await time('filter',()=>page(subset),runs)));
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
    output.changed=Number(median(output.samples).toFixed(3));
    delete output.samples;
    console.log(backend,'changed',output.changed,'ms');
    compare('outside',prior.revision);
    await db.close();
    db=await time('reopen',open);
    assert.equal((await db.get(path)).id,first.id);
    assert.equal((await db.get(second)).id,prior.id);
    const reopened=await db.query(one);
    assert.equal(reopened.records[0].revision,updated.revision);
    compare('reopen',reopened.records.map(r=>[r.path,r.frontmatter.title]));
    const count=await db.query({...query,limit:2,offset:tasks-1});
    assert.equal(count.records.length,1,backend+' task count differs');
    compare('last',shape(count));
    console.log(JSON.stringify({backend,writeCheck:options.writeCheck,...output}));
  } finally {
    try { await db?.close(); }
    finally { rmSync(root,{recursive:true,force:true}); }
  }
}
