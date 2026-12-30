// Compare two ways of running the same untrusted exchange. Both sides
// must agree on every stored byte, including the confirmed planner digest.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {parseArgs} from 'node:util';
import {loadEngine} from 'mdbase-blood/node';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
const {values}=parseArgs({options:{
  edits:{type:'string',default:'128'},files:{type:'string',default:'100'},batch:{type:'string',default:'32'},
  backend:{type:'string',default:'both'},portable:{type:'boolean'},resident:{type:'boolean'}
}});
const sizes=['edits','files','batch'].map(k=>Number(values[k]));
const [edits,files,batch]=sizes;
assert(sizes.every(x=>Number.isSafeInteger(x)&&x>0)&&batch<=64&&!(values.portable&&values.resident));
assert(['wasm','native','both'].includes(values.backend));
const options={collection:'notes',initial:{files:Object.fromEntries(Array.from({length:files},(_,i)=>
  [i+'.md','---\ncount: 0\n---\nNote '+i+'\n']))}};
const writer={...options,device:'field'};
const hash=s=>createHash('sha256').update(s).digest('hex');
function median(data){return [...data].sort((a,b)=>a-b)[Math.floor(data.length/2)];}
const ms=n=>Number(n.toFixed(2));
let reference;
async function sample(backend,resident) {
  const engine=await loadEngine(backend);
  const live=resident&&await import('mdbase-blood/node');
  const t=performance.now();
  const log=resident?await live.openReplicaLog({...options,backend}):new ReplicaLog(engine,options);
  let peer;
  try {
    peer=resident?await live.openReplica({...writer,backend}):new Replica(engine,writer);
    const opened=performance.now();
    const submits=[],exchanges=[],lookups=[];
    for(let i=1;i<=edits;i++){
      const id=(i-1)%files+'.md';
      let start=performance.now();
      const got=await peer.submit('edit-'+i,{op:'update',id,patch:{count:i}});
      submits.push(performance.now()-start);
      assert.equal(got.state,'pending');
      if(i===edits||i%batch===0) {
        start=performance.now();
        const report=await peer.sync(log,{limit:batch});
        exchanges.push(performance.now()-start);
        assert.equal(report.head.seq,i);
        assert.equal(peer.pending,0);
        assert.equal(report.receipts.length,(i-1)%batch+1);
        start=performance.now();
        const receipt=await peer.receipt('edit-1');
        lookups.push(performance.now()-start);
        assert.equal(receipt.seq,1);
      }
    }
    const finished=performance.now();
    const state=await peer.view(),remote=await log.view();
    assert.deepEqual(state.visible,remote.confirmed);
    for(let i=Math.max(1,edits-files+1);i<=edits;i++){
      const slot=(i-1)%files;
      assert.equal(state.visible.files[slot+'.md'],'---\ncount: '+i+'\n---\nNote '+slot+'\n');
    }
    const start=performance.now();
    const text=await peer.serialize(),logText=await log.serialize();
    const snapshot=performance.now()-start;
    const verified=performance.now();
    assert.deepEqual(Replica.restore(engine,text).head,log.head);
    assert.deepEqual(ReplicaLog.restore(engine,logText).head,peer.head);
    const verify=performance.now()-verified;
    const digests=[hash(text),hash(logText)];
    if(reference)assert.deepEqual(digests,reference);
    reference=digests;
    console.log(JSON.stringify({backend,mode:resident?'resident':'portable',edits,files,batch,open:ms(opened-t),
      edit:ms(median(submits)),exchange:ms(median(exchanges)),firstReceipt:ms(lookups[0]),
      lastReceipt:ms(lookups.at(-1)),total:ms(finished-opened),snapshot:ms(snapshot),verify:ms(verify),
      bytes:Buffer.byteLength(text),head:peer.head.hash}));
  } finally {
    await log.close?.();
    await peer?.close?.();
  }
}
for(const backend of values.backend==='both'?['native','wasm']:[values.backend]){
  if(!values.resident)await sample(backend,false);
  if(!values.portable)await sample(backend,true);
}
