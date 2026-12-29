// Test the binary index codec independently of any storage engine.
// The Rust process serializes SortAtom::key(). The two Blood builds must
// match its exact bytes as well as its decisions on untrusted key material.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const bin=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(bin),wasm=await wasmEngine(readFileSync(bin+'.wasm'));
const type=readFileSync('examples/tasks/_types/task.md','utf8').replace('modified: {type: string, format: date-time}',[
  'local: {type: string, format: local-date-time}',
  '      when: {oneOf: [{format: local-date-time}, {format: date-time}]}',
  '      nested: {type: object, properties: {due: {type: string, format: date}}}',
  '      dotted.name: {type: string, format: date-time}'
].join('\n'));
const files={'mdbase.yaml':readFileSync('examples/tasks/mdbase.yaml','utf8'),
  '_types/task.md':type,'_types/log.md':type.replaceAll('task','log').replace('format: date}', 'format: time}')};
const config=(entries,max_bytes)=>({op:'index_keys',entries,max_bytes});
const operations=[];
const values=[null,true,false,0,1,-1,-0,4,-4,0.5,-0.5,1.125,-1.125,[],{},[1,2],[0],{a:1,b:null},'','\x00','Å','café','é','😂','東京',
  9007199254740991n,9007199254740992n,9007199254740993n,9223372036854775807n,-9223372036854775808n];
const main=values.map(value=>({value}));
main.push({});
const bits=Buffer.alloc(8);
const literal=n=>({value:JSON.rawJSON(Number.isInteger(n)&&!String(n).includes('e')?String(n)+'.0':String(n))});
for(const n of [Number.MIN_VALUE,2**-1022,Number.MAX_VALUE,1e-321,1e-240,1e-32,1e32,1e240,2**53,2**63,0.1,0.2,0.3,4,1/3,Math.PI]){
  main.push(literal(n),literal(-n));
}
let state=457;
function rnd(n){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  return Math.floor(state*(n/4294967296));
}
for(let i=0;i<3000;i++){
  const value=BigInt.asIntN(64,BigInt(rnd(2**32))<<32n | BigInt(rnd(2**32)));
  main.push({value});
  bits.writeBigInt64BE(value);
  const n=bits.readDoubleBE();
  if(Number.isFinite(n))main.push(literal(n));
}
const special=[{segments:[]},{segments:['']},{segments:['a.b']},{segments:['a','b']},{segments:['a.b','é']},{segments:['a','💜','\x00']}];
for(const mtime of [null,-9223372036854775808n,-62135596800001,-62135596800000,-1001,-1000,-999,-1,0,1,1337,253402300799999,253402300800000,9223372036854775807n]){
  special.push({mtime});
}
for(const path of [['due'],['created'],['local'],['when'],['nested','due'],['dotted.name'],['dotted','name'],['value']]){
  for(const types of [[],['task'],['TASK'],['log'],['task','log'],['task','unknown']]){
    for(const value of ['2024-02-29','2025-02-29','2024-02-29T08:00:00.987654321-03:45','2024-02-29T08:00:00.123456789Z',
      '2026-04-05T02:30','2026-10-04T02:30:00','2026-10-04T12:15:59.123456789','0001-01-01T00:00:00Z','bad',null,6,true]){
      special.push({value,path,types});
    }
  }
}
operations.push(config(main),config(special));
const sample=main.slice(0,42).concat(special.slice(0,23));
for(const limit of [0,1,2,3,4,7,8,10,11,12,15,16,17,18,19,20,64])operations.push(config(sample,limit));
let compared=0,rejected=0;
function run(ops){
  const request={op:'collection',files,operations:ops};
  const operations=ops.map(op=>({...op,entries:op.entries.map(item=>{
    if(!JSON.isRawJSON(item.value))return item;
    // Round-trip literal supplied to Blood, exact same double to the Rust API.
    bits.writeDoubleBE(Number(item.value.rawJSON));
    const {value,...params}=item;
    return {...params,oracle_f64:bits.toString('hex')};
  })}));
  const [ref]=rustBatch([{...request,operations}]);
  const a=native(request),b=wasm(request);
  assert.deepEqual(a,b,'native and WASM differ');
  assert.ok(a.results,JSON.stringify(a.error??Object.keys(a)));
  const diffs=[];
  for(const [i,row] of a.results.entries()){
    const expected=ref.results[i];
    assert.equal(row.version,2);
    assert.equal(row.keys.length,ops[i].entries.length);
    assert.equal(expected.keys.length,row.keys.length);
    for(const [j,key] of row.keys.entries()){
      compared++;
      if(key.error)rejected++;
      if(!isDeepStrictEqual(key,expected.keys[j]))diffs.push({input:ops[i].entries[j],max:ops[i].max_bytes,got:key,want:expected.keys[j]});
    }
  }
  if(diffs.length){
    writeFileSync('build/index-key-diffs.json',stringify(diffs));
    console.log('Differences',diffs.length,'/',compared);
    console.log(stringify(diffs.slice(0,6)));
    throw Error('codec mismatch');
  }
  return a.results.map(row=>row.keys);
}
const [numeric,typed]=run(operations);
const keys=[...numeric,...typed].filter(row=>row.kind!==undefined).map(({kind,key})=>({kind,key}));
const variants=[];
for(const row of keys){
  const bytes=Buffer.from(row.key,'hex');
  if(bytes.length){
    bytes[rnd(bytes.length)]^=1<<rnd(8);
    variants.push({...row,key:bytes.toString('hex')});
  }
}
for(const kind of [0,1,2,3,4,5,6,7,255,256,-1]){
  for(const key of ['','00','01','0','GG','0200','80','c0af','eda080','f09f9193','FF','0000000000000000','ff'.repeat(11),'00'.repeat(12),
    '0100000000000000000001','0200008000000000000000','0200008000000000000001','80000000000000003b9ac9ff','80000000000000003b9aca00']){
    variants.push({kind,key});
  }
}
for(let i=0;i<2048;i++){
  const kind=[2,3,4][i%3];
  const bytes=Buffer.alloc(kind===2?11:kind===3?12:rnd(17));
  for(let j=0;j<bytes.length;j++)bytes[j]=rnd(256);
  if(kind===2)bytes[0]=i%2?0:2;
  variants.push({kind,key:bytes.toString('hex')});
}
const [decoded]=run([config(keys),config(variants),config(keys.slice(0,64),10)]);
assert.deepEqual(keys,decoded);
console.log(compared,'index entries agree with Rust on both targets,',rejected,'refusals,',keys.length,'valid round trips');
