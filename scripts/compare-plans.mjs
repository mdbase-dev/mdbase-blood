// Run batches of typed mutations in the pinned Rust planner and in both
// Blood targets. Keep exact expected and actual values on divergence.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {residentChecks} from './check-resident.mjs';
import {rustBatch} from './rust-collection.mjs';

export const dev=process.argv.includes('--dev');
const native=nativeEngine(dev?'build/dev':'build/mdbase');
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
export const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
export const clock_ms=1767225600000;
export const config={'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  validation: error\n'};
export const empty={files:config,ids:{}};
export const head={stage:'head'}, submit={stage:'submit'}, recover={stage:'resurrect'};
export const stages=[head,submit,recover];
export const mutate=(op,opts={})=>({ops:Array.isArray(op)?op:[op],source:'api',details:true,clock_ms,seed:'00'.repeat(32),...opts});
// The pinned serde_json adapter visits map keys in lexicographic order.
// Feed the same ordered values to both engines before either serializes YAML.
function ordered(x){
  if (Array.isArray(x)) return x.map(ordered);
  if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map(k=>[k,ordered(x[k])]));
  return x;
}
const compact=reply=>reply.valid?reply:{valid:false,index:reply.index,
  error:{code:reply.error.code,reason:reply.error.details?.reason??null}};
const count=(o,k)=>o[k]=(o[k]??0)+1;
export function comparison(name){
  const resident=residentChecks();
  const pending=[], diffs=[], errors={}, effects={}, labels={}, cases={};
  const stats={traces:0,accepted:0,rejected:0,steps:0,operations:0,restored:0,fills:0,conflicts:0,rewrites:0,broken:0,issues:0};
  const add=(label,state,...mutations)=>pending.push([label,ordered({op:'record_history',state,mutations})]);
  function compare(){
    while(pending.length){
      const tests=pending.splice(0,32);
      const batch=tests.map(([,req])=>req);
      const rust=rustBatch(batch.map(req=>({operations:[req]})));
      const got=native.batch(batch);
      assert.deepEqual(wasm.batch(batch),got);
      resident.add(batch,got);
      const resumes=[];
      for(const [i,request] of batch.entries()){
        const label=tests[i][0],expected=rust[i].results[0],actual=compact(got[i]);
        stats.traces++;
        count(cases,label);
        stats.steps+=request.mutations.length;
        for (const event of request.mutations) stats.operations+=event.ops.length;
        if(expected.valid){
          stats.accepted++;
          for(const receipt of expected.entries){
            stats.conflicts+=receipt.conflicts.length;
            stats.rewrites+=receipt.details?.link_rewrites.length??0;
            stats.broken+=receipt.details?.broken_links.length??0;
            stats.issues+=receipt.details?.issues.length??0;
            stats.fills+=receipt.details?.base_text_fills.length??0;
            for(const effect of receipt.effects) count(effects,effect.kind);
          }
          if(request.mutations.length>1&&same(expected,actual)) resumes.push([i,Math.ceil(request.mutations.length/2)]);
        }else{
          stats.rejected++;
          count(errors,expected.error.reason??expected.error.code);
        }
        if(!same(expected,actual)){
          const step=expected.entries?.findIndex((e,j)=>!same(e,actual.entries?.[j]));
          count(labels,label);
          if(labels[label]<=64)diffs.push({label,step,expected,actual,request});
        }
      }
      if(!resumes.length) continue;
      const first=wasm.batch(resumes.map(([i,n])=>({...batch[i],mutations:batch[i].mutations.slice(0,n)})));
      const last=native.batch(resumes.map(([i,n],j)=>({...batch[i],state:first[j].state,mutations:batch[i].mutations.slice(n)})));
      for(const [j,[i]] of resumes.entries()){
        assert.equal(last[j].valid,true,stringify(last[j].error));
        assert.deepEqual({...last[j],entries:[...first[j].entries,...last[j].entries]},got[i]);
        stats.restored++;
      }
    }
  }
  async function finish(){
    compare();
    console.log(name,'vs Connect',JSON.stringify(stats));
    console.log('Effects',JSON.stringify(effects));
    console.log('Rejections',JSON.stringify(errors));
    if(diffs.length) {
      writeFileSync('build/'+name+'-diffs.json',stringify(diffs,2));
      process.exitCode=1;
      console.error('Divergent histories',JSON.stringify(labels));
    }
    await resident.finish();
    return {stats,effects,errors,cases,diffs};
  }
  return {add,compare,finish};
}
