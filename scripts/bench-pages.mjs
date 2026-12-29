// Traverse the entire order and check every projected value. Host wall
// times include the request and response transport on both backends.
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {snapshot,path} from './bench-data.mjs';
import {instant} from './rust-collection.mjs';

const {values}=parseArgs({options:{size:{type:'string',default:'10000'},limit:{type:'string',default:'100'},
  dev:{type:'boolean'},backend:{type:'string',default:'both'}}});
const n=Number(values.size),limit=Number(values.limit);
assert.ok(Number.isSafeInteger(n)&&n>1&&n<=65536&&Number.isSafeInteger(limit)&&limit>=1&&limit<=1024&&limit<n);
assert.ok(['native','wasm','both'].includes(values.backend));
const executable=values.dev?'build/dev':'build/mdbase';
const files=snapshot(n,false);
const input={clock:instant,types:['task'],limit,
  select:['status','priority','due'],
  order_by:[{field:'priority',direction:'desc'},{field:'due'},{field:'status'}],'x-blood-page':true};
const expected=Array.from({length:n},(_,i)=>i).sort((a,b)=>
  b%5-a%5||a%28-b%28||Number(a%4!==0)-Number(b%4!==0)||a-b);
const ms=n=>Number(n.toFixed(3));
const percentile=(seq,p)=>ms(seq.toSorted((a,b)=>a-b)[Math.floor(seq.length*p)]);
for(const backend of values.backend==='both'?['native','wasm']:[values.backend]){
  const open=backend==='native'?()=>openNativeSession(files,{executable}):await wasmSessions(readFileSync(executable+'.wasm'));
  const start=performance.now(),db=await open(files),opened=performance.now();
  try{
    let first,after,offset=0,firstToken;
    const samples=[];
    do{
      const t=performance.now(),res=await db.page(input,after),duration=performance.now()-t;
      const stats=res.meta['x-blood-page'];
      if(offset===0){
        assert.equal(stats.mode,'build');
        assert.equal(stats.evaluated,n);
        first=duration;
        firstToken=res.meta.next_cursor;
      }else{
        assert.equal(stats.mode,'reuse');
        assert.equal(stats.evaluated,0);
        samples.push(duration);
      }
      assert.equal(res.meta.total_count,n);
      assert.equal(res.results.length,Math.min(n-offset,limit));
      for(const {path:p,values} of res.results){
        const id=expected[offset++];
        assert.equal(p,path(id));
        assert.equal(values.status,id%4?'open':'done');
        assert.equal(values.priority,1+id%5);
        assert.equal(values.due,'2027-01-'+String(1+id%28).padStart(2,'0'));
      }
      after=res.meta.next_cursor;
      assert.equal(res.meta.has_more,offset<n);
    }while(after);
    assert.equal(offset,n);
    const chosen=path(expected.at(-1));
    const changed=await db.sync({[chosen]:files[chosen].replace('priority: 1','priority: 5')});
    assert.equal(changed.valid,true);
    const t=performance.now();
    const res=await db.plan({...input,op:'query_page',after:firstToken});
    const invalid=performance.now()-t;
    assert.equal(res.results[0].error.code,'stale_cursor');
    console.log(JSON.stringify({backend,rows:offset,limit,pages:1+samples.length,open_ms:ms(opened-start),first_ms:ms(first),
      subsequent_median_ms:percentile(samples,0.5),p95_ms:percentile(samples,0.95),
      all_calls_ms:ms(first+samples.reduce((a,b)=>a+b,0)),stale_ms:ms(invalid)}));
  }finally{await db.close();}
}
