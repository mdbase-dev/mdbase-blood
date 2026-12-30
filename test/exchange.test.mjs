import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,symlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {wasmEngine,formatReply,parse} from '../lib/engine.mjs';
import {nativeEngine} from '../lib/native.mjs';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';

const target=process.env.MDBASE_REPLICA_BUILD??'mdbase';
const cli='build/'+target,wasm=await wasmEngine(readFileSync(cli+'.wasm')),native=nativeEngine(cli);
const seed={files:{'Walk.md':'---\n# keep\ntitle: Walk\n---\none\ntwo\nthree\n','Index.md':'Go [[Walk]].\n'},ids:{map:'Walk.md',index:'Index.md'}};
const options={initial:seed,collection:'hill'};
const add=(id,path=id+'.md')=>({op:'create',id,path,document:id+'\n'});
const text=(value)=>typeof value==='string'?value:formatReply(value);
function space(t){
  const folder=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','exchange-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  function file(name,value){const path=join(folder,name);writeFileSync(path,text(value));return path;}
  function invoke(args,input){
    const child=spawnSync(cli,['exchange',...args],{input:input===undefined?'':text(input),
      encoding:'utf8',maxBuffer:64*1024*1024,timeout:45000});
    if(child.error)throw child.error;
    assert.equal(child.signal,null);
    return child;
  }
  function run(args,input){
    const {status,stdout,stderr}=invoke(args,input);
    assert.equal(status,0,stderr);
    return parse(stdout);
  }
  function fail(pattern,args,input){
    const {status,stdout,stderr}=invoke(args,input);
    assert.notEqual(status,0);assert.equal(stdout,'');assert.match(stderr,pattern);
  }
  return {folder,file,invoke,run,fail};
}

test('new log, fork peers, offline edit, one-page sync, select, and recover a lost reply',async t=>{
  const {run,file,fail,invoke}=space(t);
  const log=file('log',run(['new','hill','-'],seed));
  const old=readFileSync(log,'utf8');
  const peer=run(['fork',log,'field']);
  const base=file('local',peer);
  const other=file('other',run(['fork',log,'desk']));
  const move={op:'rename',id:'map',from:'Walk.md',to:'Trail.md',update_refs:true};
  const a=file('a',run(['edit',base,'walk','-'],move));
  const field=file('field',run(['edit',a,'survey','-'],[add('Camp'),add('Route')]));
  const edit={op:'update',id:'map',patch:{title:'Day walk'}};
  const desk=file('desk',run(['edit',other,'name','-'],{ops:[edit],clock_ms:1234}));
  const status=run(['inspect',desk]);
  assert.equal(status.pending,1);
  assert.equal(status.collection,'hill');
  assert.equal(status.device,'desk');
  assert.match(status.visible.files['Walk.md'],/Day walk/);
  assert.deepEqual(status.confirmed.files,seed.files);
  // Command replay is a lookup. Even changing its arguments is not a
  // second edit, and gets a diagnostic on stderr.
  const duplicate=invoke(['edit',desk,'name','-'],add('new'));
  assert.equal(duplicate.status,0);
  assert.match(duplicate.stderr,/Replayed/);
  assert.deepEqual(parse(duplicate.stdout),parse(readFileSync(desk,'utf8')));
  const first=run(['sync',log,field,'--only','log','--limit','1']);
  assert.equal(first.entries.length,2);
  const advanced=file('lost',first);
  const sync=run(['sync',advanced,desk,field,'--limit=1']);
  assert.equal(sync.head.seq,3);
  assert.deepEqual(sync.reports.map(r=>[r.device,r.queued,r.appended]),[['desk',1,1],['field',2,0]]);
  const final=run(['select','-','--only','peer:field'],sync);
  assert.deepEqual(final,sync.peers[1]);
  assert.deepEqual(run(['select','-','--only','log'],sync),sync.log);
  assert.deepEqual(run(['sync',log,field,desk,'--only','peer:field']),final);
  assert.deepEqual(run(['fork','-','observer'],sync.log).entries,final.entries);
  const confirmed=run(['inspect','-'],final);
  assert.equal(confirmed.pending,0);
  assert.equal(confirmed.receipts.survey.seq,2);
  assert.equal(confirmed.confirmed.files['Index.md'],'Go [[Trail]].\n');
  assert.match(confirmed.visible.files['Trail.md'],/# keep\ntitle: Day walk/);
  assert.equal(readFileSync(log,'utf8'),old);
  assert.equal(run(['inspect',field]).pending,2);
  assert.deepEqual(Replica.restore(wasm,formatReply(final)).view().visible,confirmed.visible);
  fail(/No such device/,['select','-','--only','peer:other'],sync);
  fail(/does not match/,['select','-','--only','log'],{...sync,head:status.head});
});

test('start from an actual typed folder, apply lifecycle and preserve source on refusal',t=>{
  const {run,file,fail}=space(t);
  const snapshot=run(['from-folder','camp','examples/tasks']);
  const log=file('log',snapshot),id='Tasks/Print maps.md';
  const field=file('field',run(['fork',log,'keyboard']));
  const update=status=>({op:'update',id,patch:{status}});
  const edited=run(['edit',field,'complete','-'],update('done'));
  const {visible}=run(['inspect','-'],edited);
  assert.match(visible.files[id],/status: done/);
  assert.match(visible.files[id],/# Keep the paper set/);
  assert.match(visible.files[id],/modified:/);
  assert.equal(run(['inspect',field]).pending,0);
  fail(/exchange failed/i,['edit',field,'broken','-'],update('invalid'));
  assert.equal(readFileSync('examples/tasks/'+id,'utf8'),snapshot.initial.files[id]);
});

test('one failed batch preserves the refused request while later changes still travel',t=>{
  const {run,file,fail}=space(t);
  const log=file('log',run(['new','empty']));
  let a=run(['fork',log,'first']),b=run(['fork',log,'later']);
  a=run(['edit','-','one',file('first',add('a','Place.md'))],a);
  b=run(['edit','-','two',file('second',[add('s'),add('b','Place.md')])],b);
  b=run(['edit','-','three',file('third',add('c'))],b);
  const peers=[file('a',a),file('b',b)];
  const report=run(['sync',log,...peers]);
  assert.equal(report.head.seq,2);
  assert.equal(report.reports[1].rejected[0].mutation,'two');
  assert.equal(report.peers[1].rejected.two.request.mutation.ops.length,2);
  assert.deepEqual(run(['inspect','-'],report.log).visible.files,{'Place.md':'a\n','c.md':'c\n'});
  fail(/Rejected edits/,['sync',log,...peers,'--only','log']);
  assert.deepEqual(run(['select','-','--only','peer:later'],report),report.peers[1]);
});

test('reject a corrupt file, stale log, duplicate identity, collision or wrong endpoint without output',t=>{
  const {run,file,fail,folder}=space(t);
  const log=file('log',run(['new','fresh']));
  const a=file('a',run(['fork',log,'a']));
  const b=file('b',run(['fork',log,'b']));
  const x=file('x',run(['edit',a,'same','-'],add('X')));
  const y=file('y',run(['edit',b,'same','-'],add('Y')));
  const done=file('confirmed',run(['sync',log,x]).peers[0]);
  fail(/duplicate_device/,['sync',log,x,a]);
  fail(/wrong_endpoint/,['sync',log,x,log]);
  fail(/mutation_collision/,['sync',log,x,y]);
  fail(/wrong_endpoint/,['fork',x,'new']);
  fail(/diverged/,['sync',log,done]);
  fail(/wrong_collection/,['sync','-',a],run(['new','other']));
  fail(/invalid_archive/,['sync',log,x,'-'],{...parse(readFileSync(b,'utf8')),device:'c'});
  fail(/Invalid exchange JSON/,['inspect','-'],'{"keys":1,"keys":2}');
  fail(/Only one/,['sync','-','-']);
  fail(/page size/,['sync',log,x,'--limit','65']);
  fail(/Unexpected option/,['edit',x,'fresh','-','--apply']);
  fail(/Incorrect|Unknown/,['fork',log]);
  const link=join(folder,'link');symlinkSync('log',link);
  fail(/regular file/,['inspect',link]);
});

test('portable archive sync agrees with the ordinary transport across replay, three peers and 65+ entries',async t=>{
  const {run,file}=space(t);
  const log=new ReplicaLog(wasm,options);
  const peers=['north','east','south'].map(device=>new Replica(wasm,{...options,device}));
  const change=title=>({op:'document',id:'map',base:{path:'Walk.md',document:seed.files['Walk.md']},
    new:{path:'Walk.md',document:seed.files['Walk.md'].replace('title: Walk','title: '+title)}});
  peers[0].submit('f',change('Field'));
  peers[1].submit('s',change('School'));
  for(let i=0;i<70;i++)peers[2].submit('x'+i,add('N'+i));
  const attachment=parse(readFileSync('examples/files.json','utf8')).mutations[1].ops[0];
  attachment.content.size=18446744073709551615n;
  // The fixture normally uses "map", already assigned to Walk.md.
  const dup=new Replica(wasm,{...options,device:'dup'});
  assert.equal(dup.submit('conflict',attachment,{clock_ms:42}).state,'rejected');
  attachment.id='attachment';
  assert.equal(peers[2].submit('large',attachment,{clock_ms:42}).state,'pending');
  const input={op:'replica',action:'sync',state:parse(log.serialize()),peers:peers.map(p=>parse(p.serialize()))};
  const archives=input.peers.map((p,i)=>file(i+'-peer',p));
  const receipt=run(['sync','-',...archives],input.state);
  for(const p of peers)await p.sync(log,{limit:11});
  for(const p of peers)await p.sync(log);
  const goal=peers.map(p=>parse(p.serialize()));
  assert.deepEqual(receipt.peers,goal);
  assert.deepEqual(receipt.log,parse(log.serialize()));
  assert.equal(receipt.conflicts.length,1);
  assert.equal(receipt.head.seq,73);
  for(const engine of [native,wasm]){
    assert.deepEqual(engine({...input,limit:9}),receipt);
    assert.deepEqual(engine({...input,limit:64}),receipt);
    assert.equal(engine({...input,limit:0}).error.code,'invalid_request');
    const next=engine({...input,state:receipt.log,peers:receipt.peers});
    assert.deepEqual(next.peers,goal);
    assert.deepEqual(next.log,receipt.log);
    assert.equal(next.reports.reduce((n,r)=>n+r.appended,0),0);
    const observer=engine({op:'replica',action:'fork',state:receipt.log,device:'read',limit:13});
    assert.equal(observer.head.seq,73);
    assert.deepEqual(observer.state.entries,receipt.log.entries);
  }
});
