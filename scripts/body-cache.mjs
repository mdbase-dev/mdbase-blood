// Drive a small independent FIFO model. Supply the set it predicts to
// Connect on each cut. The two Blood sessions only receive the initial
// limits and changes, including stale edits after repeated eviction.
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openHistory,wasmHistories} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const executable=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const wasm=await wasmHistories(readFileSync(executable+'.wasm'));
const digest=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const path='N.md',id='entry';
const pre='\ufeff---\r\nname: N\r\n---\r\n';
const makeState=body=>({files:{[path]:pre+body},ids:{[id]:path}});
const counts={steps:0,preview:0,rejected:0,fills:0,evictions:0,rollbacks:0,reopens:0};
for(const max_entries of [1,3,6,17])for(const max_bytes of [25,75,500]){
  const limits={max_entries,max_bytes};
  const fifo=[];
  const checkpoint=()=>({...limits,oldest_first:fifo.map(text=>({text,revision:digest(text)}))});
  const body=i=>'🌿 '+i+'\r\nsame\r\n'+('Q'.repeat((i*73)%21))+'\r\n';
  let current=body(0);
  const seed={...makeState(current),body_cache:limits};
  let a=await openHistory(seed,{backend:'native',executable}),b=await wasm(seed);
  const cases=[];
  for(let i=1;i<=96;i++){
    const prior=Object.fromEntries(fifo.map(s=>[digest(s),s]));
    const state={...makeState(current),retained_bodies:prior};
    const stale=i%3===0;
    const fallback=body(Math.max(i-2,0));
    const base=i%6===0&&fifo.length?fifo[0]:fallback;
    // An edit proposing the original body is a merge that keeps the live
    // text, or a refusal when the digest has fallen out of the window.
    const op={op:'update',id,body:stale?base:body(i%23)};
    if(stale)op.body_base=digest(base);
    const mutation={source:'api',stage:'submit',details:true,clock_ms:1767225600000+i,ops:[op]};
    const request={operations:[{op:'record_history',state,mutations:[mutation]}]};
    if(!stale && current!==op.body){
      if(!fifo.includes(current)&&Buffer.byteLength(current)<=max_bytes){
        fifo.push(current);
        while(fifo.length>max_entries||fifo.reduce((total,x)=>total+Buffer.byteLength(x),0)>max_bytes){
          fifo.shift();
          counts.evictions++;
        }
      }
      current=op.body;
    }
    cases.push({request,mutation,cache:checkpoint(),text:current});
  }
  const oracle=rustBatch(cases.map(x=>x.request));
  try{
    for(const [i,{mutation,cache,text}] of cases.entries()){
      const result=oracle[i].results[0];
      const {ops,...options}=mutation;
      const refused=e=>e.cause.error.code===result.error.code && e.cause.error.details.reason===result.error.reason;
      for(const h of [a,b]){
        const before=await h.checkpoint();
        if(result.valid){
          assert.deepEqual(await h.preview(ops,options),result.entries[0]);
          assert.deepEqual(await h.checkpoint(),before);
          if(i%8===1){
            await assert.rejects(h.extend([mutation,{ops:[]}]),e=>e.cause.index===1);
            assert.deepEqual(await h.checkpoint(),before);
          }
          assert.deepEqual(await h.submit(ops,options),result.entries[0]);
        }else{
          await assert.rejects(h.preview(ops,options),refused);
          await assert.rejects(h.submit(ops,options),refused);
          assert.deepEqual(await h.checkpoint(),before);
        }
        const after=await h.checkpoint();
        assert.equal(after.files[path],pre+text);
        assert.deepEqual(after.body_cache,cache);
      }
      counts.steps++;
      if(result.valid){
        counts.preview++;
        counts.fills+=result.entries[0].details.base_text_fills.length;
        if(i%8===1)counts.rollbacks++;
      }else counts.rejected++;
      if(i===47){
        const first=await a.checkpoint(),second=await b.checkpoint();
        await a.close();await b.close();
        a=await openHistory(second,{backend:'native',executable});
        b=await wasm(first);
        counts.reopens+=2;
      }
    }
  }finally{await a.close();await b.close();}
}
console.log('Ordered cache vs model and Connect',JSON.stringify(counts));
