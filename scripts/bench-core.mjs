// A resident comparison. Same pinned clock and immutable source rows,
// same JSON session adapter for both native programs. Compile the Wasm
// module once. Change the requested keys or window each iteration.
// Every sample, including warm-ups, must pass independent checks.
import assert from 'node:assert/strict';
import {loadavg} from 'node:os';
import {parseArgs} from 'node:util';
import {readFileSync} from 'node:fs';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {instant,rustBatch} from './rust-collection.mjs';
import {snapshot,path} from './bench-data.mjs';

const {values}=parseArgs({options:{
  sizes:{type:'string',default:'1000,10000'},runs:{type:'string',default:'9'},
  workloads:{type:'string'},dev:{type:'boolean'},binary:{type:'string'},candidate:{type:'string'},samples:{type:'boolean'}
}});
const sizes=values.sizes.split(',').map(Number);
const runs=Number(values.runs);
assert.ok(sizes.every(n=>Number.isSafeInteger(n)&&n>=100&&n<=50000));
assert.ok(Number.isSafeInteger(runs)&&runs>=1&&runs<=100);
const blood=values.binary??(values.dev?'build/dev':'build/mdbase');
const oracle='build/mdbase-oracle';
const engines={
  rust:files=>openNativeSession(files,{executable:oracle}),
  native:files=>openNativeSession(files,{executable:blood}),
  wasm:await wasmSessions(readFileSync(blood+'.wasm'))
};
// Give both builds the same requests, adapter and independent oracle.
// Keep paired executions adjacent and alternate which build goes first.
if(values.candidate){
  engines.candidateNative=files=>openNativeSession(files,{executable:values.candidate});
  engines.candidateWasm=await wasmSessions(readFileSync(values.candidate+'.wasm'));
}
const label=i=>'Task '+String(i).padStart(6,'0');
const page=25;
const jobs={
  all:(i,n)=>({offset:(i*97)%(n-page),count:n}),
  lookup:(i,n,k)=>({where:'title == "'+label(k)+'"',count:1}),
  range:(i,n,k)=>({where:'title >= "'+label(k)+'" && title < "'+label(k+64)+'"',count:64}),
  body:(i,n,k)=>({where:'file.body.contains("task '+label(k).slice(-6)+'.")',include_body:true,count:1}),
  tags:i=>({where:'tags.exists(t, t == "area/'+i%11+'")',order_by:[{field:'due',direction:'desc'}]}),
  sort:i=>({where:'status == "open" && priority <= 3',order_by:[{field:'priority'},{field:'due'}],offset:i*7}),
  projections:i=>({projections:{rank:'priority * 2',score:'projection.rank - 1'},where:'projection.score > '+(1+i%4),
    select:['title','projection.score',{name:'high',expr:'priority <= 2'}],order_by:[{field:'projection.rank',direction:'desc'}]}),
  groups:(i,n,k)=>({where:'title >= "'+label(k)+'" && title < "'+label(k+64)+'"',count:64,
    group_by:[{field:'status'}],summaries:[{function:'sum',field:'priority'}]}),
};
const workloads=values.workloads?.split(',')??Object.keys(jobs);
assert.ok(workloads.every(k=>Object.hasOwn(jobs,k)));
const rounded=x=>+x.toFixed(3);
const median=values=>{
  const data=values.slice().sort((a,b)=>a-b),mid=Math.floor(data.length/2);
  return rounded((data[mid]+data[data.length-1-mid])/2);
};
const rotate=(list,k)=>[...list.slice(k%list.length),...list.slice(0,k%list.length)];
for(const n of sizes){
  const files=snapshot(n,false),db={},open_ms={};
  const names=Object.keys(engines);
  const tests=workloads.map(name=>Array.from({length:runs+1},(_,i)=>{
    const k=(i*8963+13)%(n-64);
    const {count,...args}=jobs[name](i,n,k);
    return {name,k,count,op:{op:'query',clock:instant,types:['task'],limit:page,select:['title','priority','due'],...args}};
  }));
  // Independently confirm the resident adapter against the ordinary,
  // unmodified reference query executor for a small snapshot.
  const reference=n<=1024?rustBatch(tests.map(([{op}])=>({op:'collection',files,operations:[op]}))):null;
  try{
    for(const name of names){
      const started=performance.now();
      db[name]=await engines[name](files);
      open_ms[name]=rounded(performance.now()-started);
      assert.equal(db[name].catalog.records,n);
    }
    console.log(JSON.stringify({n,open_ms,reference:reference?.length??0}));
    // Time a second pass on Blood with the maintained order, posting
    // lists and scalar fast path all disabled. Use the same resident rows.
    const modes=values.candidate
      ? ['rust','native','candidateNative','wasm','candidateWasm',
         'nativeScan','candidateNativeScan','wasmScan','candidateWasmScan']
      : [...names,'nativeScan','wasmScan'];
    for(const [index,work] of tests.entries()){
      const times=Object.fromEntries(modes.map(name=>[name,[]]));
      const first={},load=[];
      let rows=0,matched=0;
      for(const [i,{op,name,k,count}] of work.entries()){
        let expected=(!i&&reference)?reference[index].results[0]:undefined;
        if(values.samples)load.push(rounded(loadavg()[0]));
        const order=values.candidate
          ? ((index+i)%2?modes.toReversed():modes)
          : rotate(modes,index+i);
        for(const backend of order){
          const session=db[backend.replace(/Scan$/,'')];
          const scan=backend.endsWith('Scan');
          const command=scan?{...op,'x-blood-full-scan':true,'x-blood-candidates':i===0}:op;
          const before=performance.now();
          const result=await session.query(command);
          const elapsed=performance.now()-before;
          if(i)times[backend].push(elapsed);
          else if(values.samples)first[backend]=rounded(elapsed);
          if(!i&&scan){
            assert.deepEqual(result.meta['x-blood-candidates'],{mode:'scan',evaluated:n,indexed:false});
            delete result.meta['x-blood-candidates'];
          }
          assert.equal(result.valid,true);
          expected??=result;
          assert.deepEqual(result,expected,[n,name,i,backend].join(' '));
        }
        assert.deepEqual(expected.diagnostics,[]);
        if(count!==undefined)assert.equal(expected.meta.total_count,count,name);
        if(['lookup','body','range','groups'].includes(name))assert.equal(expected.paths[0],path(k));
        assert.ok(expected.results.length<=page);
        if(i){rows+=expected.results.length;matched+=expected.meta.total_count;}
      }
      console.log(JSON.stringify({n,name:work[0].name,runs,matched,rows,
        ...(values.candidate?{load:loadavg().map(x=>rounded(x))}:{}),
        ms:Object.fromEntries(modes.map(name=>[name,median(times[name])])),
        ...(values.samples?{load1:load,first_ms:first,
          samples_ms:Object.fromEntries(modes.map(key=>[key,times[key].map(rounded)]))}:{})}));
    }
  }finally{for(const session of Object.values(db))await session.close();}
}
