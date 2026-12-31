// This consumes the transitions emitted by Blood's verify model. It has
// no independent rules for ordering operations. Recreate the shortest path
// to each state in a fresh folder so every edge has an isolated history.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {loadEngine} from 'mdbase-blood/node';
import {Replica} from 'mdbase-blood/replica';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplicaLog,storedReader} from '../lib/replica-store.mjs';
import {write,checkout,killCheckout} from '../test/standalone-checkout.mjs';

const graph=new Map();
for(const line of readFileSync(process.argv[2],'utf8').split('\n')){
  if(!line.startsWith('review-edge '))continue;
  const [,from,step,reply,to]=line.split(' ');
  if(!graph.has(from))graph.set(from,[]);
  graph.get(from).push({from,step,reply,to});
}
const paths=new Map([['0/0/-1/held',[]]]);
for(const [state,trace] of paths)for(const arc of graph.get(state)){
  if(!paths.has(arc.to))paths.set(arc.to,[...trace,arc]);
}
assert.equal(graph.size,19);
assert.equal(paths.size,graph.size);
for(const arcs of graph.values())assert.equal(new Set(arcs.map(e=>e.step)).size,10);

const names=['A','B'];
const path=id=>id+'.md';
const original=id=>'top\nmiddle\nlog'+id+'\n';
const chosen=id=>'top\nmiddle\nchosen'+id+'\n';
const newer='new\nmiddle\nlogB\n';
const create=(id,name,document)=>({op:'create',id,path:path(name),document});
const settings={device:'field',collection:'reviews'};
const engine=await loadEngine('wasm');
const peers=async(file,fn)=>{
  const log=StoredReplicaLog.open(engine,file);
  try{return await fn(log)}finally{log.close()}
};
const opened=async(root,fn)=>{
  const folder=ReplicaFolder.open(engine,root);
  try{return await fn(folder)}finally{folder.close()}
};
const read=name=>readFileSync(name,'utf8');

async function start(t){
  mkdirSync(t.root);
  const folder=ReplicaFolder.create(engine,t.root,settings);
  try{
    const opts={collection:settings.collection,initial:folder.initial};
    const log=new StoredReplicaLog(engine,t.file,opts);
    try{
      t.author=new Replica(engine,{...opts,device:'author'});
      t.author.submit('win',names.map(n=>create(n,n,original(n))));
      for(const n of names)folder.submit('claim'+n,create('mine'+n,n,'draft'+n));
      await t.author.sync(log);
      const received=await folder.sync(log);
      assert.equal(received.held.length,2);
    }finally{log.close()}
  }finally{folder.close()}
}

function die(t,cut,choices){
  // The native probe observes a SQLite commit. A replay that returns
  // the previous receipt may not perform another database write. In that
  // one case kill the JS host after the idempotent submit returns.
  if(t.native&&!(cut==='submitted'&&t.state.endsWith('/saved'))){
    killCheckout(t.root,cut,choices?'resolve':'recover',{id:'choice',choices});
  }else{
    const args=['--no-warnings','test/journal-child.mjs',t.root,cut,'replica','wasm'];
    if(choices)args.push('review',JSON.stringify(choices));
    else args.push('recover');
    const child=spawnSync(process.execPath,args,{encoding:'utf8',timeout:60000});
    assert.ifError(child.error);
    assert.equal(child.signal,'SIGKILL',child.stderr);
  }
  t.cuts++;
}

async function apply(t,{from,step,reply,to}){
  assert.equal(t.state,from);
  const {root,file,native}=t;
  if(reply==='idle'||reply==='busy'){
    // The controller has no applicable command (e.g. a choice while a
    // previous request is being recovered). Still check the physical state.
    assert.equal(from,to);
    t.skips++;
  }else if(step==='review'){
    const view=native?checkout(root,'view'):ReplicaFolder.inspect(engine,root).view;
    assert.equal(view.reviewable,true);
    t.shown=view.record_holds;
    assert.equal(t.shown.length,2);
  }else if(step==='remote-edit'){
    t.author.submit('amend',{op:'document',id:'B',base:{path:'B.md',document:original('B')},
      new:{path:'B.md',document:newer}});
    await peers(file,log=>t.author.sync(log));
  }else if(step==='exchange'){
    if(native)write(root,'sync',{log:file});
    else await peers(file,log=>opened(root,folder=>folder.sync(log)));
  }else if(step==='restart'){
    if(native)write(root,'recover');
    else await opened(root,()=>{});
  }else if(step==='save')die(t,'submitted');
  else{
    const choices=t.shown.map(({record,id,revision})=>({id,revision,how:'use',text:chosen(record)})).reverse();
    if(step==='retry'||step==='alter')choices.reverse();
    if(step==='alter')choices[0].text='new answer';
    if(step==='omit')choices.pop();
    if(step==='repeat')choices[1]=choices[0];
    if(step==='retry'){
      const result=native?write(root,'resolve',{id:'choice',choices}):
        await opened(root,folder=>folder.resolveHolds('choice',choices));
      assert.equal(result.replayed,true);
      assert.deepEqual(result.written,[]);
      assert.equal(result.receipt.mutation,'choice');
      assert.equal(result.receipt.state,reply);
    }else if(reply==='prepared')die(t,'capturing',choices);
    else if(native)assert.throws(()=>write(root,'resolve',{id:'choice',choices}),{code:reply});
    else await assert.rejects(opened(root,folder=>folder.resolveHolds('choice',choices)),{code:reply});
  }
  t.state=to;
}

function verify(t){
  const [remote,local,shown,phase]=t.state.split('/');
  const dir=join(t.root,'.mdbase/blood-replica');
  const marker=JSON.parse(read(join(dir,'checkout.json'))).payload;
  const busy=['prepared','saved'].includes(phase);
  const released=['queued','confirmed','again'].includes(phase);
  const pending=['saved','queued'].includes(phase);
  const confirmed=phase==='confirmed';
  assert.equal(Boolean(marker.capturing),busy);
  assert.equal(marker.resolved?.length??0,Number(released));
  if(busy||released){
    const answer=busy?marker.capturing.answer:marker.resolved[0];
    assert.equal(answer.key,'choice');
    assert.equal(!!answer.submitted,released);
    assert.match(answer.digest,/^sha256:[0-9a-f]{64}$/);
  }
  assert.deepEqual(marker.accepted.slice().sort(),released?['claimA','claimB']:[]);
  if(busy){
    assert.equal(marker.capturing.key,'choice');
    assert.deepEqual(marker.capturing.release.slice().sort(),['claimA','claimB']);
  }
  const screen=t.shown?.find(entry=>entry.record==='B');
  assert.equal(screen?.theirs,shown==='-1'?undefined:shown==='1'?newer:original('B'));
  const saved=storedReader(engine,join(dir,'peer.sqlite'),settings);
  const log=storedReader(engine,t.file);
  try{
    const view=saved.view(),published=log.view().visible.files;
    assert.equal(log.head.seq,1+Number(remote)+Number(confirmed));
    assert.equal(saved.head.seq,1+Number(local)+Number(confirmed));
    assert.equal(saved.pending,Number(pending));
    assert.equal(view.receipts.choice?.state,pending?'pending':confirmed?'confirmed':phase==='again'?'rejected':undefined);
    for(const n of names){
      const here=local==='1'&&n==='B'?newer:original(n);
      const there=remote==='1'&&n==='B'?newer:original(n);
      const disk=released?chosen(n):'draft'+n;
      assert.equal(view.receipts['claim'+n].state,'rejected');
      assert.equal(view.visible.files[path(n)],pending||confirmed?chosen(n):here);
      assert.equal(published[path(n)],confirmed?chosen(n):there);
      assert.equal(read(join(t.root,path(n))),disk);
      assert.equal(marker.disk.files[path(n)],disk);
    }
  }finally{saved.close();log.close()}
  if(!busy){
    const view=ReplicaFolder.inspect(engine,t.root).view;
    assert.equal(view.held.length,phase==='again'?1:released?0:2);
    if(phase==='again'){
      assert.equal(view.record_holds.length,2);
      for(const row of view.record_holds)assert.equal(row.mine,chosen(row.record));
    }
    assert.deepEqual(view.dirty,[]);
  }
}

for(const native of [true,false]){
  let edges=0,cuts=0,idle=0;
  for(const [from,trace] of paths)for(const arc of graph.get(from)){
    const dir=resolve(mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','model-review-')));
    const t={root:join(dir,'notes'),file:join(dir,'log.sqlite'),state:'0/0/-1/held',native,cuts:0,skips:0};
    try{
      await start(t);
      for(const step of trace)await apply(t,step);
      const before=t.skips;
      await apply(t,arc);
      verify(t);
      edges++;cuts+=t.cuts;idle+=t.skips-before;
    }catch(error){
      console.error({native,trace:trace.map(e=>e.step),arc});
      throw error;
    }finally{rmSync(dir,{recursive:true,force:true})}
  }
  assert.equal(edges,190);
  console.log(native?'Blood':'Wasm',{states:paths.size,edges,idle,commands:edges-idle,cuts});
}
