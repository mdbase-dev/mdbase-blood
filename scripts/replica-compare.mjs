import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync, writeFileSync} from 'node:fs';
import {nativeEngine} from '../lib/native.mjs';
import {wasmEngine} from '../lib/engine.mjs';
import {Replica, ReplicaLog} from '../lib/replica.mjs';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
import {wasmReplicas} from 'mdbase-blood/replica-session';
import cases from './replica-cases.mjs';
import reference, {checkConvergence} from './replica-reference.mjs';

const hash=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
function op({id,guard,seen,body_base,...edit}) {
  edit.id=String(id);
  // The Rust fixture builds a Rename with update_refs.unwrap_or(true).
  if (edit.op==='rename') edit.update_refs??=true;
  if (guard!==undefined) edit.if_revision=hash(guard);
  if (seen!==undefined) edit.base_revision=hash(seen);
  if (body_base!==undefined) {edit.body_base=hash(body_base);edit.body_base_text=body_base;}
  if (edit.op==='update_live') {edit.op='update';edit.require_live=true;}
  return edit;
}
function receipt(value) {
  if (!value) return {failure:['not_found',null]};
  return {state:value.state,status:value.status??null,seq:value.seq??null,conflicts:value.conflicts?.length??0,
    error:value.problem?[value.problem.code,value.problem.reason??null]:null};
}
function records({ids,files}) {
  return Object.fromEntries(Object.entries(ids).map(([id,path])=>[id,{path,document:files[path]}]));
}
async function view(peer,{keys,read}) {
  const v=await peer.view();
  const visible=records(v.visible);
  for(const [id,record] of Object.entries(visible)){
    if(!read.includes(Number(id))){delete visible[id];continue;}
    record.state=Object.hasOwn(v.pending_records,id)?'pending':'confirmed';
    record.at=v.latest[id]??0;
    record.unresolved=0;
  }
  return {confirmed:records(v.confirmed),visible,through:v.head.seq,pending:v.pending,holds:v.deferred.length,
    unresolved:v.conflicts.length,receipts:Object.fromEntries(keys.map(id=>[id,receipt(v.receipts[id])]))};
}
async function trace({name,devices,steps},factory,reopen=factory) {
  const collection='trail';
  const log=await factory.openReplicaLog({collection});
  const peers=[],time=[];
  try {
    for (let i=1;i<=devices;i++) {
      peers[i]=await factory.openReplica({collection,device:String(i)});
      time[i]=1700000000000;
    }
    const out=[];
    for(const [index,x] of steps.entries()) {
      const d=x.device,peer=peers[d];
      try {
        if(x.restart) {
          const archive=await peer.serialize();
          await peer.close?.();
          peers[d]=await (x.planner_slot?reopen:factory).openReplica({archive});
        }
        else if(x.ops) {
          out.push(receipt(await peer.submit(String(x.key),x.ops.map(op),{clock_ms:time[d],timezone:'UTC',
            conflict_mode:x.reject?'reject':'record',source:x.external?'external':'api'})));
        } else if(x.read) out.push(await view(peer,x));
        else if(x.sync) {
          time[d]+=x.advance??0;
          if(x.lose_append){
            const {packet}=await peer.offer();
            const {status}=await log.append(packet);
            assert.equal(status,'applied');
            assert(peer.pending>0);
            // Ignore the reply. A connected device can still learn the
            // result by reading back the log, just as it can after a push.
            if(x.lose_append==='connected'){
              const page=await log.read(peer.head);
              await peer.receive(page.packet);
            }
          } else await peer.sync(log,{rounds:x.sync});
        } else assert.fail('unknown trace step');
      } catch(e) {
        throw Error(name+' step '+index+' '+JSON.stringify(x),{cause:e});
      }
    }
    return out;
  } finally {
    for(const endpoint of [log,...peers])await endpoint?.close?.();
  }
}
function portable(engine) {
  return {
    openReplica:options=>options.archive?Replica.restore(engine,options.archive):new Replica(engine,options),
    openReplicaLog:options=>new ReplicaLog(engine,options)
  };
}
const dev=process.argv.includes('--dev');
const which=dev?'dev':'mdbase';
const runNative=!process.argv.includes('--wasm');
const runWasm=!process.argv.includes('--native');
const engines={};
const native={backend:'native',executable:'build/'+which};
const wasm=runWasm?readFileSync('build/'+which+'.wasm'):null;
if(!process.argv.includes('--resident')){
  if(runNative)engines.native=portable(nativeEngine(native.executable));
  if(runWasm)engines.wasm=portable(await wasmEngine(wasm));
}
if(!process.argv.includes('--portable')){
  if(runNative)engines['native-session']={
    openReplica:o=>openReplica({...o,...native}),openReplicaLog:o=>openReplicaLog({...o,...native}),
  };
  if(runWasm)engines['wasm-session']=await wasmReplicas(wasm);
}
for(const [kind,factory] of Object.entries(engines)){
  const started=performance.now(),diffs=[],result=[];
  let total=0, bad=0;
  for(const [i,c] of cases.entries()){
    const rows=await trace(c,factory);
    const exp=reference[i];
    result.push(rows);
    total+=rows.length;
    if(!isDeepStrictEqual(rows,exp)) {
      for(const [n,row] of rows.entries())if(!isDeepStrictEqual(row,exp[n])){
        diffs.push({name:c.name,n,actual:row,expected:exp[n]});bad++;
      }
    }
  }
  const wrong=new Set(diffs.map(d=>d.name));
  console.log(kind+':',cases.length-wrong.size+'/'+cases.length,'traces,',total-bad+'/'+total,'observations matched in',((performance.now()-started)/1000).toFixed(2)+'s');
  if(diffs.length) {
    writeFileSync('build/replica-diffs-'+kind+'.json',JSON.stringify(diffs,null,2));
    console.error('Differences',[...wrong].slice(0,12));process.exitCode=1;
  } else checkConvergence(result);
}

// Reopen a pending peer from its archive on a different target, including
// the two directions between resident and one-shot clients.
const moves=cases.map((c,i)=>[c,i]).filter(([c])=>c.steps.some(s=>s.planner_slot));
for(const [from,factory] of Object.entries(engines)){
  for(const [to,reopen] of Object.entries(engines)){
    if(from===to)continue;
    let count=0,observed=0;
    for(const [c,i] of moves){
      const rows=await trace(c,factory,reopen);
      assert.deepEqual(rows,reference[i],from+' to '+to+' '+c.name);
      count+=c.steps.filter(s=>s.planner_slot).length;
      observed+=rows.length;
    }
    console.log(from+' to '+to+':',count,'reopens,',observed,'matching observations');
  }
}
