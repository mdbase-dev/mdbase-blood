// Force a fresh order on every call by alternating equivalent declarations.
// Time each mode on the same resident inventory in a balanced order.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {snapshot,path} from './bench-data.mjs';

const {values}=parseArgs({options:{size:{type:'string',default:'10000'},runs:{type:'string',default:'5'},dev:{type:'boolean'}}});
const n=Number(values.size),runs=Number(values.runs);
assert.ok(Number.isInteger(n)&&n>=100&&n<=60000);
assert.ok(Number.isInteger(runs)&&runs>0&&runs<=32);
const file=values.dev?'build/dev':'build/mdbase';
const open=await wasmSessions(readFileSync(file+'.wasm'));
const files=snapshot(n,false);
for(const key of ['mdbase.yaml','_types/base.md','_contracts/base.md'])files[key]=readFileSync('examples/bases/'+key,'utf8');
const view='Views/List.base';
const cases=[
  ['sparse','status == "open" && file.hasTag("area/4") && date(due) < today()',i=>i%4!==0&&i%11===4&&i%28<16],
  ['broad','status == "open"',i=>i%4!==0],
  ['unknown','priority >= 3',i=>i%5>=2],
];
files[view]='views:\n'+cases.map(([name,expr])=>Array.from({length:2},(_,i)=>
  '  - name: '+name+i+'\n    type: table\n    filters: '+JSON.stringify(expr)+'\n'+
  '    order: [file.name, title, due, status]\n    sort: [{property: file.path, direction: ASC}]\n'
).join('')).join('');
const median=values=>+values.slice().sort((a,b)=>a-b)[Math.floor(values.length/2)].toFixed(2);
for(const [backend,openSession] of [['native',f=>openNativeSession(f,{executable:file})],['wasm',open]]){
  const db=await openSession(files);
  try{
    for(const [i,[name,,accept]] of cases.entries()){
      const expected=Array.from({length:n},(_,i)=>i).filter(accept).map(path);
      const offset=Math.floor(expected.length/2),limit=25;
      const times=[[],[]];
      let counts;
      for(let run=0;run<=runs;run++){
        let first;
        for(const mode of [run%2,1-run%2]){
          const opts={window:{offset,limit},index:2*i+(mode^run%2),timezone:'UTC',
            clock:'2027-01-17T12:00:00Z',property_types:{due:'date'},candidate_scan:!!mode,
            row_properties:['title','priority'],'x-blood-index':true,'x-blood-scan':true};
          const before=performance.now();
          const result=await db.executeBase(view,opts);
          const duration=performance.now()-before;
          if(run)times[mode].push(duration);
          assert.equal(result['x-blood-index'],'build');
          assert.equal(result.matched,expected.length);
          assert.deepEqual(result.rows.map(r=>r.path),expected.slice(offset,offset+limit));
          if(mode){
            counts=result['x-blood-scan'];
            if(name!=='unknown')assert.equal(counts.skipped,n+1-expected.length);
          }
          delete result['x-blood-scan'];
          assert.equal(result.view.index,opts.index);
          assert.equal(result.view.name,name+(opts.index%2));
          delete result.view.index;
          delete result.view.name;
          first??=result;
          assert.deepEqual(result,first);
        }
      }
      console.log(JSON.stringify({backend,n,runs,name,matched:expected.length,counts,full_ms:median(times[0]),candidate_ms:median(times[1])}));
    }
  }finally{await db.close();}
}
