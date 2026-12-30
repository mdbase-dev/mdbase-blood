import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync, writeFileSync} from 'node:fs';
import {nativeEngine} from '../lib/native.mjs';
import {wasmEngine} from '../lib/engine.mjs';
import {Replica, ReplicaLog} from '../lib/replica.mjs';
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
function view(peer,{keys,read}) {
  const v=peer.view();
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
async function trace({name,devices,steps},engine) {
  const collection='trail';
  const log=new ReplicaLog(engine,{collection});
  const peers=[],time=[];
  for (let i=1;i<=devices;i++) {
    peers[i]=new Replica(engine,{collection,device:String(i)});
    time[i]=1700000000000;
  }
  const out=[];
  for(const [index,x] of steps.entries()) {
    const d=x.device,peer=peers[d];
    try {
      if(x.restart) peers[d]=Replica.restore(engine,peer.serialize());
      else if(x.ops) {
        out.push(receipt(peer.submit(String(x.key),x.ops.map(op),{clock_ms:time[d],timezone:'UTC',
          conflict_mode:x.reject?'reject':'record',source:x.external?'external':'api'})));
      } else if(x.read) out.push(view(peer,x));
      else if(x.sync) {
        time[d]+=x.advance??0;
        if(x.lose_replies){
          const {packet}=peer.offer();
          const {status}=log.append(packet);
          assert.equal(status,'applied');
          assert(peer.pending>0);
          // Simulate disconnect with no delivery of the append reply.
        } else await peer.sync(log,{rounds:x.sync});
      } else assert.fail('unknown trace step');
    } catch(e) {
      throw Error(name+' step '+index+' '+JSON.stringify(x),{cause:e});
    }
  }
  return out;
}
const dev=process.argv.includes('--dev');
const which=dev?'dev':'mdbase';
const runNative=!process.argv.includes('--wasm');
const runWasm=!process.argv.includes('--native');
const engines={};
if (runNative) engines.native=nativeEngine('build/'+which);
if (runWasm) engines.wasm=await wasmEngine(readFileSync('build/'+which+'.wasm'));
for(const [kind,engine] of Object.entries(engines)){
  const started=performance.now(),diffs=[],result=[];
  let total=0, bad=0;
  for(const [i,c] of cases.entries()){
    const rows=await trace(c,engine);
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
