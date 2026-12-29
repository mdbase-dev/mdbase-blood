// Replay sparse file batches against both sessions. A third engine has
// an opaque host file changed on every structural step so it reconstructs
// the complete catalog and compares *all* records for watch messages.
// A fourth instance runs stateless plans from the expected text bytes.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession,wasmSessions,wasmEngine,plan,nextFiles} from '../lib/node.mjs';
import {instant,seed} from './rust-collection.mjs';
import {snapshot,path,query} from './bench-data.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(binary+'.wasm'));
const wasm=await wasmSessions(module),cold=await wasmEngine(module);
const opts={now:()=>instant,seed:()=>seed};
let state=0x716c3e11;
const next=n=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state*n/4294967296);};
const note=(i,title=i)=>'---\ntype: task\ntitle: Task '+title+'\nid: item-'+i%29+
  '\npriority: '+(i%5+1)+'\nstatus: '+(i%3?'open':'done')+'\nref: "[[item-'+(i+2)%29+']]"\n---\n'+
  '[[shared]] [[Tasks/000001]] [[item-'+i%29+']]';
const incoming={op:'query',select:[{name:'links',expr:'file.backlinks'}],clock:instant};
const counts={batches:0,added:0,removed:0,edited:0,notifications:0,moves:0,comparisons:0,queryRows:0};
const opaque='ignore-structural-proof.bin';
for(let run=0;run<6;run++){
  let files={...snapshot(28,true),'other/shared.md':note(27),'near/shared.md':note(33),'src.md':'[[shared]] [[item-1]]'};
  files['mdbase.yaml']='spec_version: "0.3.0"\nsettings: {timezone: UTC, id_field: id}\n';
  const host=await openNativeSession(files,{...opts,executable:binary});
  const guest=await wasm(files,opts);
  const rebuilt=await wasm(files,opts);
  let sequence=0;
  const check=async (delta)=>{
    const watch={id:'sample-'+run+'-'+sequence,observed_at:instant};
    const request={action:'sync',changes:delta,watch};
    const reference=await rebuilt.send({...request,changes:{...delta,[opaque]:'iteration '+sequence++}});
    const native=await host.send(request),browser=await guest.send(request);
    assert.ok(reference.valid);
    assert.deepEqual(native,reference);
    assert.deepEqual(browser,reference);
    counts.batches++;
    counts.notifications+=native.events.length;
    counts.moves+=native.events.filter(e=>e.kind==='record_renamed').length;
    for(const [path,value] of Object.entries(delta)){
      if(value===null)counts.removed++;
      else if(Object.hasOwn(files,path))counts.edited++;
      else counts.added++;
    }
    files=nextFiles(files,{valid:true,changes:delta});
  };
  try{
    await host.query(query);await guest.query(query);
    for(let i=0;i<40;i++){
      const keys=Object.keys(files).filter(k=>k.startsWith('Tasks/'));
      const shuffled=keys.slice();
      for(let j=shuffled.length-1;j>0;j--){
        const k=next(j+1);
        [shuffled[j],shuffled[k]]=[shuffled[k],shuffled[j]];
      }
      const delta={},width=1+next(5);
      for(let j=0;j<width;j++) {
        const to=path(500+i*10+j),from=shuffled[j];
        delta[from]=null;
        delta[to]=next(3)===0?files[from]:note(next(100),next(11));
      }
      for(let j=width;j<width+3;j++)delta[shuffled[j]]=note(next(100),next(5));
      if(i%9===0)delta['shared.md']=note(i);
      if(i%9===4)delta['shared.md']=null;
      if(i%7===1)delta['Tasks/UNIQUE.md']=note(i);
      if(i%7===2)delta['Tasks/unique.md']=note(i);
      if(i%7===4)delta['Tasks/UNIQUE.md']=null;
      if(i%7===5)delta['Tasks/unique.md']=null;
      if(i%11===2)delta['Invalid.md']='---\nvalue: [\n---\n';
      if(i%11===5)delta['Invalid.md']=null;
      await check(delta);
      if(i%3===1)await check({[shuffled[width]]:note(0),['extra-'+i+'.md']:note(i),'gone.md':null});
      const operations=[query,incoming,{op:'validate_all'},{op:'validate',path:shuffled[width]},
        {op:'read',path:path(500+i*10)},{op:'query',types:['task'],where:'priority > 1',limit:5,offset:2,clock:instant}];
      const reference=plan(cold,files,operations,opts);
      assert.ok(reference.results[1].valid);
      counts.queryRows+=reference.results[1].results.length;
      for(const db of [host,guest]){
        const {version,...live}=await db.plan(operations);
        assert.deepEqual(live,reference);
        counts.comparisons+=operations.length;
        const result=await db.snapshot();
        assert.deepEqual(result,{...files});
        assert.deepEqual(Object.keys(result).filter(k=>k.startsWith('Tasks/')),Object.keys(files).filter(k=>k.startsWith('Tasks/')));
      }
    }
  } finally { await host.close();await guest.close();await rebuilt.close(); }
}
console.log('Record inventory and observation replay',JSON.stringify(counts));
