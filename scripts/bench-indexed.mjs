// Compare selective reads over changing data. Feed identical commands into
// both providers, one at a time. Exclude reference checks from all timings.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openIndexedSession} from '../lib/indexed.mjs';
import {openNativeSession,openWasmSession} from '../lib/node.mjs';
import {snapshot,path} from './bench-data.mjs';
import {instant} from './rust-collection.mjs';

const {values}=parseArgs({options:{
  size:{type:'string',default:'10000'},rounds:{type:'string',default:'24'},
  backend:{type:'string',default:'both'},dev:{type:'boolean'},compact:{type:'boolean'}
}});
const n=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isSafeInteger(n)&&n>=64&&n<=65536);
assert.ok(Number.isSafeInteger(rounds)&&rounds>=2&&rounds<=Math.min(n,1000));
assert.ok(['both','native','wasm'].includes(values.backend));
const executable=values.dev?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const ms=n=>Number(n.toFixed(3));
const label=i=>'Task '+String(i).padStart(6,'0');
const measure=async fn=>{
  const start=performance.now(),answer=await fn();
  return [answer,performance.now()-start];
};
const median=samples=>ms(samples.toSorted((a,b)=>a-b)[Math.floor(samples.length/2)]);
const index=values.compact?{fields:['priority','title'],body:false}:undefined;
for(const backend of values.backend==='both'?['native','wasm']:[values.backend]){
  const files=snapshot(n,false);
  const options=backend==='native'?{executable,backend,index}:{wasm,backend,index};
  const reference=()=>backend==='native'?openNativeSession(files,{executable}):openWasmSession(wasm,files);
  const [plain,openPlain]=await measure(reference);
  let indexed;
  try{
    const [session,openSql]=await measure(()=>openIndexedSession(files,options));
    indexed=session;
    const metrics={};
    const compare=async(name,round,fn)=>{
      const values=metrics[name]??={plain:[],sql:[]};
      const answers={};
      for(const [key,db] of (round%2?[['plain',plain],['sql',session]]:[['sql',session],['plain',plain]])){
        const [answer,elapsed]=await measure(()=>fn(db));
        values[key].push(elapsed);
        answers[key]=answer;
      }
      assert.deepEqual(answers.sql,answers.plain);
      return answers.sql;
    };
    for(let j=0;j<rounds;j++){
      const start=(j*7919+13)%(n-20);
      const p=path(start+8);
      const stamp={mtimes:{[p]:1767225600000+j}};
      const before=1+(start+8)%5;
      const note=files[p].replace('priority: '+before,'priority: '+(before%5+1));
      const update=await compare('sync',j,db=>db.sync({[p]:note},stamp));
      assert.equal(update.valid,true);
      files[p]=note;
      const q={clock:instant,types:['task'],select:['title','priority','file.mtime']};
      const test=(name,query)=>compare(name,j,db=>db.query({...q,...query}));
      const exact=await test('title',{where:'title == "'+label(start+8)+'"'});
      assert.deepEqual(exact.paths,[p]);
      const interval=await test('range',{
        where:'title >= "'+label(start)+'" && title < "'+label(start+20)+'"',
        order_by:[{field:'title',direction:'desc'}],offset:6,limit:7
      });
      assert.equal(interval.meta.total_count,20);
      assert.deepEqual(interval.paths,Array.from({length:7},(_,i)=>path(start+13-i)));
      assert.equal(interval.results[5].values.priority,before%5+1);
      assert.equal(Date.parse(interval.results[5].values.mtime),stamp.mtimes[p]);
      const recent=await test('recent',{where:'has(file.mtime)',order_by:[{field:'file.mtime',direction:'desc'}],limit:5});
      assert.equal(recent.paths[0],p);
      if(!values.compact&&j%4===0){
        const needle='short note for task '+String(start+8).padStart(6,'0');
        const match=await test('body',{where:'file.body.lower().contains("'+needle+'")',limit:10});
        assert.deepEqual(match.paths,[p]);
      }
    }
    const stats=indexed.stats();
    assert.equal(stats.invalidations,0,stats.problem??'');
    assert.equal(stats.fallbacks,0);
    assert.equal(stats.records,n);
    assert.equal(stats.projected,n+rounds);
    const medians=Object.fromEntries(Object.entries(metrics).map(([name,{plain,sql}])=>
      [name,{plain:median(plain),sql:median(sql)}]));
    console.log({backend,n,rounds,fields:stats.fields.length,body:!values.compact,bytes:stats.bytes,queries:stats.queries,
      openMs:{plain:ms(openPlain),sql:ms(openSql)},medianMs:medians});
  }finally{await plain.close();await indexed?.close();}
}
