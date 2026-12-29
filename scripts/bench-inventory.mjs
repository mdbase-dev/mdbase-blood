// Maintain one session, one catalog and one user-visible ordering as files
// appear and disappear. Report time for the observed delta, independent
// of subsequent queries and the final byte-for-byte inventory comparison.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {path,snapshot,query} from './bench-data.mjs';

const {values}=parseArgs({options:{
  size:{type:'string',default:'10000'},rounds:{type:'string',default:'5'},
  dev:{type:'boolean'},binary:{type:'string'},backend:{type:'string',default:'both'}
}});
const n=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isInteger(n)&&n>=100&&n<=50000);
assert.ok(Number.isInteger(rounds)&&rounds>=1&&rounds<=Math.min(100,n/4));
assert.ok(['both','native','wasm'].includes(values.backend));
const executable=values.binary??(values.dev?'build/dev':'build/mdbase');
const wasm=await wasmSessions(readFileSync(executable+'.wasm'));
const median=list=>Number(list.toSorted((a,b)=>a-b)[Math.floor(list.length/2)].toFixed(2));

for (const [backend,start] of Object.entries({native:x=>openNativeSession(x,{executable}),wasm})) {
  if(values.backend!=='both'&&values.backend!==backend)continue;
  const files=snapshot(n,true);
  const times={},live=await start(files);
  let events=0;
  async function apply(key,delta,kinds){
    const before=live.version;
    const t=performance.now();
    const result=await live.observe(delta,{ifVersion:before});
    (times[key]??=[]).push(performance.now()-t);
    assert.ok(result.valid);
    assert.equal(result.version,before+1);
    assert.deepEqual(result.events.map(event=>event.kind),kinds);
    events+=result.events.length;
    for(const [path,text] of Object.entries(delta))if(text===null)delete files[path];else files[path]=text;
  }
  try {
    const original=await live.query(query);
    for(let i=0;i<rounds;i++){
      const added='Scratch/'+i+'.md',from=path(4*i),to='Filed/'+i+'.md';
      const text=files[from].replace('status: done','status: open').replace('priority: '+(4*i%5+1),'priority: 1').replace('title: Task ','title: Added ');
      await apply('add',{[added]:text},['record_created']);
      assert.equal((await live.query(query)).meta.total_count,original.meta.total_count+1);
      await apply('rename',{[from]:null,[to]:files[from]},['record_renamed']);
      await apply('delete',{[added]:null},['record_deleted']);
      await apply('restore',{[from]:files[to],[to]:null},['record_renamed']);
      assert.deepEqual(await live.query(query),original);
    }
    const final=await live.snapshot();
    assert.deepEqual(final,files);
    assert.deepEqual(Object.keys(final).filter(k=>k.startsWith('Tasks/')),Object.keys(files).filter(k=>k.startsWith('Tasks/')));
    const ms=Object.fromEntries(Object.entries(times).map(([k,v])=>[k,median(v)]));
    console.log(JSON.stringify({backend,n,rounds,events,ms}));
  } finally { await live.close(); }
}
