// Independent provider-facing evaluation of captured record times. Compare
// direct, computed, temporal, grouped and absent fields before pagination.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {openNativeSession,wasmSessions,stringify} from '../lib/node.mjs';
import {instant,rustBatch} from './rust-collection.mjs';
import {path,snapshot} from './bench-data.mjs';

const executable=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const times=[null,-1,0,1,101,510,999,-991,-1000,-1001,1767225600123,1767225600000,1767225599999,
  -62135596800000,-62135596800001,253402300799999,253402300800000,9223372036854775807n,-9223372036854775808n];
const filters=[undefined,'has(file.mtime)','!has(file.mtime)','file.mtime < now()','file.mtime.getFullYear() == 2026',
  'file.mtime > timestamp("1969-12-31T23:59:59Z")','file.mtime == timestamp("1970-01-01T00:00:00Z")',
  'has(file.mtime) && file.mtime <= now()','priority < 3','!has(file.mtime) || file.mtime > now()',
  'status == "open" && file.mtime + duration("1s") < now()'];
const selects=[
  ['file.mtime','title'],
  ['file.mtime',{name:'timed',expr:'has(file.mtime)'},{name:'ms',expr:'file.mtime.getMilliseconds()'}],
  ['priority','file.mtime',{name:'date',expr:'has(file.mtime) ? string(file.mtime) : null'}],
  [{name:'copy',expr:'file.mtime'},{name:'exists',expr:'"mtime" in file'}],
];
const n=times.length*2,files=snapshot(n,false);
const mtimes=Object.fromEntries(times.map((ms,i)=>[path(i),ms]));
const native=await openNativeSession(files,{executable,mtimes});
const wasm=await (await wasmSessions(readFileSync(executable+'.wasm')))(files,{mtimes});
const diffs=[];
let queries=0,rows=0,diagnostics=0,pages=0;
const comparable=r=>({results:r.results,groups:r.groups??r.meta?.groups,
  diagnostics:r.diagnostics.toSorted((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)});
try{
  for(let turn=0;turn<10;turn++){
    if(turn){
      const replacements=Object.fromEntries(Array.from({length:9},(_,i)=>[
        path((turn*9+i)%n),times[(i*7+turn*3)%times.length]]));
      Object.assign(mtimes,replacements);
      const edits=turn%3?{}:{[path(turn)]:files[path(turn)]+'changed\n'};
      Object.assign(files,edits);
      if(turn%3===0&&!Object.hasOwn(replacements,path(turn)))delete mtimes[path(turn)];
      assert.deepEqual(await native.sync(edits,{mtimes:replacements}),await wasm.sync(edits,{mtimes:replacements}));
    }
    const requests=Array.from({length:44},(_,i)=>{
      const dir=(i+turn)%2?'asc':'desc';
      const order_by=[{field:'file.mtime',direction:dir},{field:'priority'}];
      const q={op:'timed_query',clock:instant,select:selects[i%4],where:filters[i%filters.length]};
      if(turn%4!==0)q.order_by=order_by;
      if(turn%5===3)q.timezone='Australia/Melbourne';
      if(turn%4===2){
        q.select=[...q.select,{name:'captured',expr:'has(file.mtime) ? file.mtime : null'}];
        q.group_by=[{field:i%2?'captured':'status'}];
        q.summaries=[{name:'first',function:'earliest',field:'captured'},{name:'last',function:'latest',field:'captured'}];
      }
      return q;
    });
    const [oracle]=rustBatch([{op:'collection',files,mtimes,operations:requests}]);
    for(const [i,{op,...q}] of requests.entries()){
      const expected=comparable(oracle.results[i]);
      const returned=await native.query(q);
      assert.deepEqual(returned,await wasm.query(q));
      const actual=comparable(returned);
      if(!isDeepStrictEqual(actual,expected)){
        const k=expected.results.findIndex((a,j)=>!isDeepStrictEqual(a,actual.results[j]));
        diffs.push({turn,i,q,k,a:actual.results[k],e:expected.results[k],actual,expected});
      }
      const paged=[];
      for await(const page of (i%2?native:wasm).pages({...q,limit:13})){
        paged.push(...page.results);
        assert.deepEqual(page.meta.groups,returned.meta.groups);
        assert.deepEqual(page.diagnostics,returned.diagnostics);
        pages++;
      }
      assert.deepEqual(paged,actual.results);
      queries++;rows+=actual.results.length;diagnostics+=actual.diagnostics.length;
    }
  }
}finally{await native.close();await wasm.close();}
console.log(queries,'queries,',rows,'rows,',diagnostics,'diagnostics,',pages,'pages,',diffs.length,'differences');
if(diffs.length){
  writeFileSync('build/timed-differences.json',stringify(diffs));
  throw Error('Provider times differ from Rust Core');
}
