// Open the same live SQLite databases from the freestanding CLI, Node's
// native transport and WebAssembly. No format converter or copy on open.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import * as fs from 'node:fs';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {loadEngine} from '../lib/node.mjs';
import {parse,formatReply} from '../lib/engine.mjs';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';

const exe=process.env.MDBASE_PEER_BINARY||'build/mdbase-local';
const native=await loadEngine('native'),wasm=await loadEngine('wasm');
const base='---\ntitle: Walk\n---\nAlong the creek\n';
const initial={files:{'Walk.md':base,'Trip.md':'[[Walk]]\n'},ids:{walk:'Walk.md',trip:'Trip.md'}};
const survey={collection:'Creek',initial},camp={...survey,device:'camp'};
const add=(id,path=id+'.md')=>({op:'create',id,path,body:id+'\n'});
const change=(id,...ops)=>({id,mutation:{ops}});
const submit=(id,...ops)=>({action:'submit',...change(id,...ops)});
function files(t) {
  const root=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','peer-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return ['log','camp','desk','extra'].map(name=>join(root,name+'.sqlite'));
}
function call(action,file,input,apply=true,error) {
  const args=['peer',action,file];
  if (input!==undefined) args.push('-');
  if (apply) args.push('--apply');
  const result=spawnSync(exe,args,{encoding:'utf8',timeout:30000,maxBuffer:32*1024*1024,
    input:input===undefined?undefined:formatReply(input)});
  assert.ifError(result.error);
  assert.equal(result.signal,null,result.stderr);
  assert.equal(result.status,error?1:0,[action,result.stderr,result.stdout.slice(0,420)].join(' '));
  const data=parse(result.stdout);
  if (error) assert.equal(data.error?.code,error,formatReply(data));
  return data;
}
const get=(action,file,input)=>call(action,file,input,false);
const open=(t,endpoint)=>{t.after(()=>endpoint.close());return endpoint;};
const sql=(file,command)=>{
  const db=new DatabaseSync(file);
  try { db.exec(command); } finally { db.close(); }
};
async function serve(t,file,write=true) {
  const child=spawn(exe,['peer','serve',file,...(write?['--apply']:[])],{stdio:['pipe','pipe','inherit']});
  const stopped=once(child,'exit');
  t.after(async()=>{child.stdin.end();if(child.exitCode==null)child.kill();await stopped;});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  async function receive() {
    const {done,value}=await lines.next();
    assert(!done,'Server stopped without a reply');
    return parse(value);
  }
  const greeting=await receive();
  assert.equal(greeting.valid,true);
  const send=async request=>{
    child.stdin.write(formatReply(request)+'\n');
    return receive();
  };
  return {child,send,greeting,receive,stopped};
}

test('a native CLI and both existing transports hand a pending rename and its lost reply back and forth',async t=>{
  const [log,local,desk,copied]=files(t);
  call('init',log,survey);
  call('join',local,{log,device:'camp'});
  const server=open(t,StoredReplicaLog.open(wasm,log));
  const peer=open(t,new StoredReplica(native,local,camp));
  const other=open(t,new StoredReplica(wasm,desk,{...survey,device:'desk'}));
  peer.submit('a',{op:'rename',id:'walk',from:'Walk.md',to:'Creek.md',update_refs:true});
  const {packet}=call('offer',local);
  assert.equal(server.append(packet).status,'applied');
  assert.equal(peer.pending,1);
  other.submit('b',{op:'update',id:'walk',patch:{done:true}});
  await other.sync(server);
  assert.equal(server.head.seq,2);
  const report=call('sync',local,{log,limit:1});
  assert.equal(report.rounds,2);
  assert.equal(report.receipts.length,2);
  assert.equal(report.pending,0);
  assert.equal(peer.receipt('a').seq,1);
  assert.deepEqual(peer.view().visible,other.view().confirmed);
  assert.equal(peer.view().visible.files['Trip.md'],'[[Creek]]\n');
  assert.deepEqual(get('query',local,{where:'done == true'}).results[0].paths,['Creek.md']);
  const before=peer.generation;
  assert.equal(call('submit',local,change('a',add('should-not-exist'))).replayed,true);
  assert.equal(before,peer.generation);
  const archive=get('export',local);
  assert.deepEqual(parse(peer.serialize()),archive);
  assert.deepEqual(parse(server.serialize()),get('export',log));
  call('import',copied,archive);
  assert.deepEqual(get('export',copied),archive);
  call('import',copied,archive,true,'store_exists');
  assert.equal(fs.statSync(copied).mode&0o777,0o600);
  const restored=open(t,new StoredReplica(wasm,copied,camp));
  assert.deepEqual(restored.view(),peer.view());
  assert.equal(call('sync',local,{log}).receipts.length,0);
});

test('resident store sees outside commits, rejects stale edits and invalidates its cache even without a generation bump',async t=>{
  const [log,peer]=files(t);
  const writer=open(t,new StoredReplica(wasm,peer,camp));
  const server=open(t,new StoredReplicaLog(native,log,survey));
  const {send,greeting}=await serve(t,peer);
  assert.equal(greeting.version,0);
  writer.submit('first',add('first'));
  const stale=await send({...submit('second',add('second')),if_version:0});
  assert.equal(stale.error.code,'concurrent_modification');
  assert.equal(stale.version,1);
  const saved=await send({...submit('second',add('second')),if_version:1});
  assert.equal(saved.version,2);
  assert.equal(writer.pending,2);
  const proposal=await send({action:'offer'});
  server.append(proposal.packet);
  await writer.sync(server);
  assert.equal((await send({action:'receipt',id:'second'})).receipt.seq,2);
  assert.equal((await send({action:'status'})).version,writer.generation);
  assert.deepEqual((await send({action:'checkpoint'})).state,parse(writer.serialize()));
  sql(peer,"UPDATE mdb_replica_entry SET entry=replace(entry,'first.md','other.md') WHERE seq=1");
  assert.equal((await send({action:'status'})).error.code,'corrupt_store');
  assert.equal((await send(submit('later',add('third')))).error.code,'corrupt_store');
  sql(peer,"UPDATE mdb_replica_entry SET entry=replace(entry,'other.md','first.md') WHERE seq=1");
  assert.equal((await send({action:'status'})).version,3);
});

test('native sync preserves both sides of a field conflict, an atomic refusal and the correction',async t=>{
  const [log,a,b]=files(t);
  call('init',log,survey);
  call('join',a,{log,device:'a'});
  call('join',b,{log,device:'b'});
  const edit=title=>({op:'document',id:'walk',base:{path:'Walk.md',document:base},
    new:{path:'Walk.md',document:base.replace('Walk',title)}});
  call('submit',a,change('blue',edit('Blue'),add('taken','Clash.md')));
  call('submit',b,change('red',edit('Red')));
  call('submit',b,change('collision',add('never'),add('late','Clash.md')));
  call('submit',b,change('next',add('after')));
  call('sync',a,{log});
  const page=call('sync',b,{log,limit:1});
  assert.equal(page.pending,0);
  assert.equal(page.head.seq,3);
  assert.equal(page.receipts.find(row=>row.mutation==='collision').state,'rejected');
  const view=get('view',b);
  assert.equal(view.conflicts.length,1);
  assert.equal(view.conflicts[0].conflict.lost.value,'Red');
  assert.equal(view.visible.files['never.md'],undefined);
  assert.equal(view.visible.files['after.md'],'after\n');
  const peer=open(t,new StoredReplica(native,b,{...survey,device:'b'}));
  assert.deepEqual(peer.view().rejections.collision.request.mutation.ops,[add('never'),add('late','Clash.md')]);
  peer.submit('choice',[{op:'update',id:'walk',patch:{title:'Both'}},{op:'conflict_dismiss',mutation:'red',id:'walk'}]);
  call('sync',b,{log});
  call('sync',a,{log});
  assert.deepEqual(get('view',a).conflicts,[]);
  assert.deepEqual(get('view',a).confirmed,peer.view().visible);
  assert.match(peer.view().visible.files['Walk.md'],/title: Both/);
  assert.equal(get('receipt',b,{id:'red'}).receipt.conflicts[0].lost.value,'Red');
});

test('full archive extension exceeds a page, replays before publish and never overwrites a fork',async t=>{
  const [log,file,other]=files(t);
  const server=new ReplicaLog(wasm,survey);
  const peer=new Replica(wasm,camp);
  call('init',log,survey);
  const start=get('export',log);
  for(let i=0;i<68;++i)peer.submit('add'+i,add('n'+i));
  await peer.sync(server);
  const state=parse(server.serialize());
  const bad=structuredClone(state);
  bad.entries[65].request.id='x';
  call('extend',log,bad,true,'invalid_archive');
  assert.deepEqual(get('export',log),start);
  assert.equal(call('extend',log,state).added,68);
  assert.equal(call('extend',log,state).added,0);
  call('extend',log,start,true,'diverged');
  call('join',file,{log,device:'reader',limit:1});
  call('extend',log,get('export',file),true,'wrong_endpoint');
  const fork=new Replica(wasm,camp),fresh=new ReplicaLog(wasm,survey);
  fork.submit('fork',add('elsewhere'));
  await fork.sync(fresh);
  call('extend',log,parse(fresh.serialize()),true,'diverged');
  assert.equal(get('status',log).version,1);
  const opened=open(t,StoredReplicaLog.open(native,log));
  assert.deepEqual(parse(opened.serialize()),state);
  const synced=open(t,new StoredReplica(wasm,other,{...survey,device:'web'}));
  await synced.sync(opened,{limit:31});
  assert.deepEqual(synced.view().visible,get('view',file).visible);
});

test('an invalid two-entry page leaves no revision reservation in the long-lived SQLite service',async t=>{
  const [log,peer]=files(t);
  const text=fs.readFileSync(new URL('fixtures/sizes-3e5f5d2-log.json',import.meta.url),'utf8').trim();
  const old=ReplicaLog.restore(wasm,text),{collection,initial,entries}=parse(text);
  const seed={collection,initial};
  const fresh=new Replica(native,{...seed,device:'another'});
  const op=entries[1].request.mutation.ops[0];
  assert.equal(fresh.submit('other-size',op).state,'pending');
  const replacement=fresh.offer().packet;
  const {packet}=old.read(fresh.head);
  assert.equal(packet.entries.length,2);
  for(const [file,action] of [[log,'append'],[peer,'receive']]){
    call('init',file,action==='append'?seed:{...seed,device:'desk'});
    const {send,greeting}=await serve(t,file);
    assert.equal(greeting.version,0);
    const refusal=await send({action,packet});
    assert.equal(refusal.error?.code,'inconsistent_size');
    assert.deepEqual((await send({action:'status'})).head,greeting.head);
    const second=await send({action,packet:replacement,if_version:0});
    assert.equal(second.status,'applied',formatReply(second));
    assert.equal(second.version,1);
    assert.deepEqual((await send({action:'view'})).confirmed.objects.q.content,op.content);
    assert.equal(get('status',file).version,1);
    assert.deepEqual(get('view',file).confirmed.objects.q.content,op.content);
  }
});

test('full archive extension rejects a contradictory size before either host writes SQLite',async t=>{
  const text=fs.readFileSync(new URL('fixtures/sizes-3e5f5d2-log.json',import.meta.url),'utf8').trim();
  const {collection,initial}=parse(text);
  const prior=ReplicaLog.restore(wasm,text);
  const [log]=files(t);
  call('init',log,{collection,initial});
  const db=open(t,StoredReplicaLog.open(native,log));
  for(const seq of [0,1]){
    const before=db.serialize();
    assert.equal(db.head.seq,seq);
    assert.throws(()=>db.extend(text),{code:'inconsistent_size'});
    call('extend',log,parse(text),true,'inconsistent_size');
    assert.equal(get('status',log).version,seq);
    assert.equal(db.serialize(),before);
    if(!seq)assert.equal(db.append(prior.read(db.head,{limit:1}).packet).status,'applied');
  }
});

test('read-only handles cannot edit, a copied seed retains integer identity and malformed streams recover',async t=>{
  const [log,a,b]=files(t);
  const wide=9007199254740993n;
  const original={collection:'湖',device:'field',initial:{
    files:{'First.md':'one\n','Other.md':'two\n'},ids:{'11':'First.md','2':'Other.md'}}};
  call('init',a,original);
  const writer=open(t,new StoredReplica(wasm,a,original));
  writer.submit('fixed',add('text'));
  const edit={op:'create',id:'integer',path:'雪.md',frontmatter:{total:wide}};
  const request=change('new',edit);
  call('submit',a,request,false,'read_only');
  assert.equal(writer.pending,1);
  call('submit',a,request);
  const result=get('query',a,{where:'total > 1',select:['total']});
  assert.equal(result.results[0].results[0].values.total,wide);
  assert.equal(writer.asCollection().read('雪.md').frontmatter.total,wide);
  const {send,child,receive,stopped}=await serve(t,a,false);
  assert.equal((await send(submit('fail',add('blocked')))).error.code,'read_only');
  const raw=Buffer.from('{"action":"receipt","id":"湖"}\n{"action":"view","action":"submit"}\n{"action":"status"}');
  const boundary=raw.indexOf('湖')+1;
  child.stdin.write(raw.subarray(0,boundary));
  await new Promise(resolve=>setImmediate(resolve));
  child.stdin.end(raw.subarray(boundary));
  assert.equal((await receive()).receipt,undefined);
  assert.equal((await receive()).error.code,'invalid_json');
  assert.equal((await receive()).pending,2);
  assert.deepEqual(await stopped,[0,null]);
  assert.equal(writer.pending,2);
  const incoming=get('export',a);
  call('import',b,incoming);
  const archive=get('export',b);
  assert.deepEqual(archive,incoming);
  assert.deepEqual(parse(writer.serialize()),archive);
  call('init',log,{collection:original.collection,initial:original.initial});
  call('sync',b,{log});
  assert.equal(open(t,StoredReplicaLog.open(wasm,log)).head.seq,2);
  const reopened=open(t,new StoredReplica(native,b,original));
  assert.equal(reopened.asCollection().read('雪.md').frontmatter.total,wide);
});

test('unsafe files, schemas, broken queues and differing origins stop without changing an existing store',t=>{
  const [log,file,link,other]=files(t);
  call('status',log,undefined,false,'missing_store');
  assert(!fs.existsSync(log));
  call('init',file,camp);
  const before=fs.readFileSync(file);
  call('init',file,survey,true,'wrong_endpoint');
  call('init',file,{...camp,collection:'other'},true,'wrong_endpoint');
  call('init',file,{...camp,initial:{files:{}}},true,'wrong_initial');
  call('submit',file,{...change('later',add('n')),if_version:3},true,'concurrent_modification');
  call('sync',file,{log:file},true,'wrong_endpoint');
  assert.deepEqual(fs.readFileSync(file),before);
  fs.symlinkSync(file,link);
  call('status',link,undefined,false,'invalid_path');
  fs.unlinkSync(link);
  fs.linkSync(file,link);
  call('status',link,undefined,false,'invalid_path');
  fs.unlinkSync(link);
  fs.symlinkSync(other,file+'-wal');
  call('submit',file,change('a',add('a')),true,'invalid_path');
  assert(!fs.existsSync(other));
  fs.unlinkSync(file+'-wal');
  sql(other,'CREATE TABLE stray(n INTEGER)');
  call('init',other,camp,true,'wrong_store');
  sql(file,'CREATE TRIGGER forbidden BEFORE INSERT ON mdb_replica_entry BEGIN SELECT 1; END');
  call('status',file,undefined,false,'wrong_store');
  sql(file,"DROP TRIGGER forbidden;UPDATE mdb_replica_state SET queue='{}'");
  call('submit',file,change('a',add('a')),true,'corrupt_store');
  call('verify',other,undefined,false,'wrong_store');
});

function cut(point,action,file,input) {
  const result=spawnSync('build/host-probe',['peer',action,file,'-','--apply'],{
    encoding:'utf8',input:formatReply(input),timeout:30000,
    env:{...process.env,MDBASE_TEST_KILL_AFTER:'peer-'+point},
  });
  assert.ifError(result.error);
  assert.equal(result.signal,'SIGKILL',action+' '+point+' '+result.stderr+' '+result.stdout.slice(0,250));
}
const editing=['before-state','state','before-commit','commit'];
const publishing=['before-entry','entry','second-entry',...editing];
test('kill during native initialization, import, queue changes or committed refusal, then reopen from Node',async t=>{
  const [log,a]=files(t);
  const author=new Replica(wasm,camp),remote=new ReplicaLog(wasm,survey);
  author.submit('one',add('one'));
  author.submit('two',add('two'));
  await author.sync(remote);
  const archive=parse(remote.serialize());
  for(const point of ['before-seed','seed',...publishing]) {
    const path=log+'-'+point;
    cut(point,'import',path,archive);
    const db=new StoredReplicaLog(wasm,path,survey);
    try {
      assert.equal(db.head.seq,point==='commit'?2:0);
      assert.equal(db.extend(remote.serialize()).added,point==='commit'?0:2);
      assert.deepEqual(get('export',path),archive);
    } finally {db.close();}
  }
  for(const point of editing) {
    const path=a+'-'+point;
    call('init',path,camp);
    cut(point,'submit',path,change('clash',add('offline','one.md')));
    const db=new StoredReplica(native,path,camp);
    try {
      assert.equal(db.pending,point==='commit'?1:0);
      db.submit('clash',add('offline','one.md'));
      db.receive(remote.read(db.head).packet);
      assert.equal(db.pending,1);
      cut(point,'offer',path,{});
      assert.equal(db.pending,point==='commit'?0:1);
      db.offer();
      assert.equal(db.receipt('clash').state,'rejected');
      assert.equal(db.generation,3);
      assert.deepEqual(get('export',path),parse(db.serialize()));
    } finally { db.close(); }
  }
});

test('kill after either side of log publication and confirmation, recover and retry exactly once',async t=>{
  const [server,local]=files(t);
  for(const point of [...publishing,'before-second','second']) {
    const a=local+'-'+point,log=server+'-'+point;
    call('init',a,camp);
    call('init',log,survey);
    call('submit',a,change('one',add('a')));
    call('submit',a,change('two',add('b')));
    cut(point,'sync',a,{log});
    const db=new StoredReplica(wasm,a,camp),service=new StoredReplicaLog(native,log,survey);
    try {
      const committed=['commit','before-second','second'].includes(point);
      assert.equal(service.head.seq,committed?2:0,point);
      assert.equal(db.pending,point==='second'?0:2,point);
      assert.equal(db.head.seq,point==='second'?2:0,point);
      if(point==='commit')await db.sync(service);
      const report=call('sync',a,{log,limit:1});
      assert.equal(report.pending,0);
      assert.equal(report.head.seq,2);
      assert.deepEqual(db.head,service.head);
      assert.equal(db.receipt('one').seq,1);
      assert.equal(db.receipt('two').seq,2);
      assert.equal(service.generation,committed?1:2);
      assert.deepEqual(get('view',a).confirmed,get('view',log).visible);
    } finally { db.close();service.close(); }
  }
});
