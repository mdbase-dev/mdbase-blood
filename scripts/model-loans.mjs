// Independent public API walk of the scanner lending model. The reference
// is a journal of successful events and a set of stable rejections. It knows
// nothing about request bases, revision storage, queue layout or checksums.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {loadEngine} from 'mdbase-blood/node';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';

const seed={collection:'expedition',initial:{files:{'Scanner.md':'free'},ids:{item:'Scanner.md'}}};
const local={...seed,device:'field'};
const ids=['a','b','c','bad'];
const steps=[...ids,'send','read','restart'];
const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const contents=id=>id==='c'?'free':'held';
const fresh=()=>({events:'',rejected:[],delivered:0,known:0});
function expected(s,n){
  const files={'Scanner.md':'free'},ids={item:'Scanner.md'};
  for(const id of s.events.slice(0,n)){
    files[id+'.md']=id;
    ids[id]=id+'.md';
    files['Scanner.md']=contents(id);
  }
  return {ids,files,aliases:{},tombstones:{}};
}
function decision(s,id){
  if(s.rejected.includes(id))return {mutation:id,state:'rejected',
    problem:{code:'conflict',reason:id==='bad'?'path_taken':'revision'}};
  const seq=s.events.indexOf(id)+1;
  if(!seq)return;
  return seq<=s.known?{mutation:id,state:'confirmed',seq,status:'applied',conflicts:[]}:
    {mutation:id,state:'pending'};
}
function transition(s,op){
  const after=structuredClone(s);
  let reply;
  if(op==='send'){
    if(s.events.length===s.known)reply='idle';
    else if(s.delivered>s.known)reply='unchanged';
    else {after.delivered++;reply='applied';}
  }else if(op==='read'){
    if(s.known===s.delivered)reply='idle';
    else {after.known++;reply='applied';}
  }else if(op==='restart')reply='restored';
  else {
    if(!decision(s,op)){
      const available=expected(s,s.events.length).files['Scanner.md']==='free';
      if(op==='bad'||available===(op==='c'))after.rejected.push(op);
      else after.events+=op;
      after.rejected.sort();
    }
    reply=decision(after,op);
  }
  return {after,reply};
}
function mutation(id){
  const note={op:'create',id,path:id+'.md',document:id};
  const update={op:'update',id:'item',body:contents(id),if_revision:hash(id==='c'?'held':'free')};
  if(id==='bad')return [{op:'update',id:'item',body:'corrupt'},{...note,path:'Scanner.md'}];
  return [note,update];
}
const snapshots=p=>[p.device.serialize(),p.log.serialize()];
const restore=(engine,[device,log])=>({
  device:Replica.restore(engine,device),log:ReplicaLog.restore(engine,log)
});
function apply(p,op){
  const {device,log}=p;
  if(op==='restart')return 'restored'; // The caller just opened both archives.
  if(op==='send'){
    const {packet,rejected}=device.offer({limit:1});
    assert.deepEqual(rejected,[]);
    return packet.entries.length?log.append(packet).status:'idle';
  }
  if(op==='read'){
    const {packet}=log.read(device.head,{limit:1});
    return packet.entries.length?device.receive(packet).status:'idle';
  }
  return device.submit(op,mutation(op));
}
function check(p,s){
  const log=p.log.view(),device=p.device.view();
  assert.equal(p.device.pending,s.events.length-s.known);
  assert.equal(device.head.seq,s.known);
  assert.equal(log.head.seq,s.delivered);
  assert.deepEqual(log.visible,expected(s,s.delivered));
  assert.deepEqual(log.confirmed,log.visible);
  assert.deepEqual(device.visible,expected(s,s.events.length));
  assert.deepEqual(device.confirmed,expected(s,s.known));
  assert.deepEqual(device.conflicts,[]);
  assert.deepEqual(device.deferred,[]);
  const receipts={};
  for(const id of ids){
    const r=decision(s,id);
    if(!r)continue;
    receipts[id]=r;
    const witness=p.device.witness(id);
    assert.deepEqual(witness.receipt,r);
    if(r.state==='rejected'){
      assert.equal(witness.records,undefined);
      continue;
    }
    const rows=witness.records.map(({id,path,revision})=>[id,path,revision]);
    assert.deepEqual(rows,[[id,id+'.md',hash(id)],['item','Scanner.md',hash(contents(id))]]);
  }
  assert.deepEqual(device.receipts,receipts);
}
export async function walk(engine){
  const records=new Map(),abstract=new Set(),queue=[];
  const transcript=createHash('sha256');
  function add(p,model,trace){
    const archives=snapshots(p);
    const key=JSON.stringify(archives);
    if(records.has(key)){
      assert.deepEqual(records.get(key),model);
      return;
    }
    check(p,model);
    records.set(key,model);
    abstract.add(JSON.stringify(model));
    queue.push({archives,model,trace});
  }
  add({device:new Replica(engine,local),log:new ReplicaLog(engine,seed)},fresh(),[]);
  let edges=0;
  for(const {archives,model,trace} of queue){
    for(const op of steps){
      const p=restore(engine,archives);
      const {after,reply}=transition(model,op);
      assert.deepEqual(apply(p,op),reply,JSON.stringify({trace,op}));
      const bytes=snapshots(p);
      if(op==='restart'||JSON.stringify(after)===JSON.stringify(model))assert.deepEqual(bytes,archives);
      transcript.update(JSON.stringify([trace,op,reply,bytes])+'\n');
      add(p,after,[...trace,op]);
      edges++;
    }
  }
  const depth=Math.max(...queue.map(n=>n.trace.length));
  assert.deepEqual([abstract.size,records.size,edges,depth],[120,249,1743,10]);
  const summary={states:records.size,edges,depth,digest:transcript.digest('hex')};
  return {summary,queue};
}
export const fixture={seed,local,steps,apply,transition,check,restore,snapshots};

if(import.meta.main){
  const backends=process.argv.slice(2);
  let prior;
  for(const backend of backends.length?backends:['wasm','native']){
    const {summary}=await walk(await loadEngine(backend));
    console.log('Scanner',backend,summary);
    if(prior)assert.deepEqual(summary,prior);
    prior=summary;
  }
}
