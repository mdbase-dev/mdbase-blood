// Reopen real Connect state between processes. Never load the two addons
// (or two different libmdbase.so files) in the same JavaScript process.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {hash} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(import.meta.url);
const rust=resolve('.reference/node/rust.node'),blood=resolve('build/hybrid.node');
const task='work/A.md',moved='work/Alpha.md',index='Index.md';
const type=String.raw`---
kind: mdbase.type
name: task
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title, status]
    properties:
      title: { type: string, minLength: 1 }
      status: { type: string, enum: [open, done] }
---
`;
const clean={holds:0,pending:0,unresolved:0};
const outside='Changed on disk.\n',inside='Changed through the client.\n';
const snapshot=r=>[r.id,r.path,r.revision,r.frontmatter.title??null,r.body];

async function visit({root,step,state,interrupt}){
  const {Collection}=await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js');
  const disk=path=>readFileSync(join(root,path),'utf8');
  const check=async path=>{
    const record=await db.get(path);
    assert.ok(record,path);
    assert.equal(record.revision,'sha256:'+hash('sha256',disk(path),'hex'));
    assert.equal(await db.document(record),disk(path));
    return record;
  };
  const db=step==='init'?await Collection.init(root,{name:'Alternating clients',timezone:'UTC'}):
    await Collection.open(root);
  try{
    if(step==='init'){
      mkdirSync(join(root,'_mdbase/types'),{recursive:true});
      writeFileSync(join(root,'_mdbase/types/task.md'),type);
      await db.rescan();
      const [a,b]=await db.batch([
        {op:'create',path:task,frontmatter:{type:'task',title:'First',status:'open'},body:'# H\n'},
        {op:'create',path:index,body:'See [[A#H|main]] and [target](work/A.md).\n'},
      ]);
      assert.deepEqual((await db.links(a)).backlinks,[b.id]);
      state={a:snapshot(await check(task)),b:snapshot(await check(index)),first:a.revision};
    }else if(step==='edit'){
      const a=await check(task);
      assert.deepEqual(snapshot(a),state.a);
      assert.deepEqual(snapshot(await check(index)),state.b);
      await assert.rejects(db.batch([
        {op:'update',target:a,set:{title:'Rolled back'}},
        {op:'create',path:'invalid.md',frontmatter:{type:'task',title:'',status:'open'}},
      ]),{code:'invalid_record'});
      assert.equal(existsSync(join(root,'invalid.md')),false);
      assert.deepEqual(snapshot(await check(task)),state.a);
      const {cursor}=await db.changes();
      const updated=await db.update(a,{set:{title:'Revised'},ifRevision:a.revision});
      const changed=await db.changes(cursor);
      assert.equal(changed.reset,false);
      assert.ok(changed.changes.some(x=>x.id===a.id && x.kind==='put'));
      assert.equal(updated.id,a.id);
      await assert.rejects(db.update(a,{set:{title:'stale'},ifRevision:a.revision}),{code:'conflict'});
      await db.rename(updated,moved,{ifRevision:updated.revision,updateRefs:true});
      assert.equal(existsSync(join(root,task)),false);
      assert.equal(disk(index),'See [[Alpha#H|main]] and [target](work/Alpha.md).\n');
      state.a=snapshot(await check(moved));
      state.b=snapshot(await check(index));
      assert.equal(state.a[0],a.id);
    }else if(step==='hold'){
      const a=await check(moved),b=await check(index);
      assert.deepEqual(snapshot(a),state.a);
      assert.deepEqual(snapshot(b),state.b);
      assert.deepEqual((await db.links(a)).backlinks,[b.id]);
      await assert.rejects(db.update(a,{set:{status:'done'},ifRevision:state.first}),{code:'conflict'});
      writeFileSync(join(root,index),outside);
      await db.replace(b,inside,{ifRevision:b.revision});
      assert.equal(disk(index),outside);
      assert.equal(await db.document(b),inside);
    }else if(step==='resolve'){
      const holds=await db.holds();
      assert.equal(holds.length,1);
      assert.equal(holds[0].id,state.b[0]);
      assert.equal(disk(index),outside);
      assert.equal(await db.document(index),inside);
      await db.resolveHold(holds[0].id,{how:'keep_mine'});
      assert.equal((await check(index)).body,outside);
      assert.equal(disk(index),outside);
      const a=await check(moved);
      const saved=await db.update(a,{set:{status:'done'},ifRevision:a.revision});
      assert.equal(saved.id,state.a[0]);
      state.a=snapshot(await check(moved));
      state.b=snapshot(await check(index));
    }else if(step==='finish'){
      assert.deepEqual(snapshot(await check(moved)),state.a);
      assert.deepEqual(snapshot(await check(index)),state.b);
      assert.equal(disk(index),outside);
      const results=await db.query({types:['task'],where:'status == "done"'});
      assert.deepEqual(results.records.map(x=>x.id),[state.a[0]]);
      await db.delete(index,{ifRevision:state.b[2]});
      assert.equal(await db.get(index),null);
      assert.deepEqual((await db.links(moved)).backlinks,[]);
    }else if(step==='verify'){
      assert.deepEqual(snapshot(await check(moved)),state.a);
      assert.equal(await db.get(index),null);
      assert.ok(!existsSync(join(root,index)));
    }else throw new Error('unknown step '+step);
    if(step!=='hold')assert.deepEqual(await db.status(),clean);
    if(state.cursor){
      const changes=await db.changes(state.cursor);
      assert.equal(changes.reset,true,'the pinned client resets its cursor on reopening');
    }
    state.cursor=(await db.changes()).cursor;
    if(interrupt){
      // Send the accepted snapshot to the parent without running close.
      writeFileSync(interrupt,JSON.stringify(state));
      process.kill(process.pid,'SIGKILL');
    }
    return state;
  }finally{await db.close();}
}

async function faultVisit({root,step,state,stage}){
  const {Collection}=await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js');
  if(step==='opening'){
    await assert.rejects(Collection.open(root),{code:'planner_unavailable'});
    return;
  }
  const db=await Collection.open(root);
  try{
    if(step==='read-outside'){
      assert.equal(await db.document('Added.md'),outside);
      assert.deepEqual(await db.status(),clean);
      return;
    }
    const a=await db.get(task);
    if(step==='fault'){
      assert.deepEqual(snapshot(a),state.a);
      const save=db.update(a,{set:{title:'Interrupted'},ifRevision:a.revision});
      await assert.rejects(save,{code:'planner_unavailable'});
      await assert.rejects(db.get(task),{code:'closed'});
    }else{
      assert.equal(a.id,state.a[0]);
      if(stage==='head')await assert.rejects(db.update(a,{set:{title:'second attempt'},ifRevision:state.a[2]}),{code:'conflict'});
      assert.equal(a.frontmatter.title,stage==='submit'?'First':'Interrupted');
      assert.equal(a.revision,'sha256:'+hash('sha256',readFileSync(join(root,task)),'hex'));
      assert.deepEqual(await db.status(),clean);
      const next=await db.update(a,{ifRevision:a.revision,set:{title:'Reopened'}});
      assert.equal(next.frontmatter.title,'Reopened');
      assert.equal(next.id,a.id);
    }
  }finally{await db.close();}
}

function run(binary,args,env={}){
  const config={...process.env,MDBASE_NATIVE:binary,...env};
  // Exercise the normal addon, including its no-diagnostics default.
  for(const key of ['MDBASE_PLANNER_TARGET','MDBASE_PLANNER_LOG','LD_LIBRARY_PATH'])delete config[key];
  const child=spawnSync(process.execPath,[script,'--child',JSON.stringify(args)],{
    env:config,encoding:'utf8',timeout:30000,
  });
  if(child.error)throw child.error;
  if(args.interrupt||env.TEST_PLAN_FAULT==='kill'){
    assert.equal(child.signal,'SIGKILL',child.stderr);
    if(args.interrupt)return JSON.parse(readFileSync(args.interrupt,'utf8'));
  }else{
    assert.equal(child.status,0,child.stderr||child.signal);
    return JSON.parse(child.stdout);
  }
}

function main(){
  const dir=mkdtempSync(resolve(process.env.MDBASE_TEST_DIR??'build','hybrid-switch-'));
  const test=mkdtempSync(resolve('build/hybrid-fault-'));
  try{
    for(const [i,first] of [rust,blood].entries()){
      const clients=[first,i?rust:blood];
      const root=join(dir,'run-'+i);
      let state;
      for(const [n,step] of ['init','edit','hold','resolve','finish','verify'].entries()){
        const interrupt=['edit','resolve'].includes(step)?join(dir,step+'-'+i):null;
        state=run(clients[n%2],{root,step,state,interrupt});
      }
      console.log(i?'Blood first':'Rust first','6 opens, 5 switches, 2 unclean exits, one resolved hold');
    }
    if(process.platform!=='linux'){
      console.log('Fault injection requires the Linux dynamic loader.');
      return;
    }
    copyFileSync(blood,join(test,'hybrid.node'));
    copyFileSync('build/libmdbase.so',join(test,'libengine.so'));
    execFileSync(process.env.CC||'cc',['-shared','-Wall','-Wextra','-Werror','-fPIC','-Ibuild',
      'test/hybrid-interrupt.c','-L'+test,'-Wl,-rpath,$ORIGIN','-Wl,--no-as-needed','-lengine','-ldl',
      '-o',join(test,'libmdbase.so')],{stdio:'inherit'});
    for(const [i,recovery] of [rust,blood].entries()){
      const root=join(dir,'opening-'+i);
      run(rust,{root,step:'init'});
      writeFileSync(join(root,'Added.md'),outside);
      run(join(test,'hybrid.node'),{root,step:'opening',stage:'external'},
        {TEST_PLAN_STAGE:'"source":"external"',TEST_PLAN_FAULT:'refuse'});
      run(recovery,{root,step:'read-outside',stage:'external'});
      for(const stage of ['submit','head'])for(const fault of ['refuse','reply','kill']){
        const root=join(dir,stage+'-'+fault+'-'+i);
        const state=run(rust,{root,step:'init'});
        run(join(test,'hybrid.node'),{root,state,step:'fault',stage},
          {TEST_PLAN_STAGE:'"stage":"'+stage+'"',TEST_PLAN_FAULT:fault});
        run(recovery,{root,step:'reopen',state,stage});
      }
      console.log('Recovered in',i?'Blood':'Rust','after 1 open failure and 6 planner failures');
    }
  }finally{
    rmSync(test,{recursive:true,force:true});
    rmSync(dir,{recursive:true,force:true});
  }
}

if(process.argv[2]==='--child'){
  const args=JSON.parse(process.argv[3]);
  const result=await (args.stage?faultVisit:visit)(args);
  process.stdout.write(JSON.stringify(result??null));
}else main();
