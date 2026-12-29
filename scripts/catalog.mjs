// Core catalog outcomes, stable diagnostic fields and digests. Wording is
// local to the implementation. Even rejected types must leave usable siblings.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {groups} from './catalog-cases.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));

function project(row,op){
  const result=structuredClone(row);
  if(op.op==='catalog') {
    for(const key of ['records','resources','record_extensions','valid']) delete result[key];
  }
  if(result.error) delete result.error.message;
  for(const item of result.diagnostics??result.issues??[]) delete item.message;
  return result;
}
const differences=[],categories=new Map();
let checked=0,registered=0,implemented=0,diagnosed=0;
for(let i=0;i<groups.length;i+=64){
  const inputs=groups.slice(i,i+64);
  const oracle=rustBatch(inputs),a=native.batch(inputs);
  assert.deepEqual(wasm.batch(inputs),a);
  for(const [j,input] of inputs.entries()){
    for(const [k,op] of input.operations.entries()){
      const want=project(oracle[j].results[k],op),got=project(a[j].results[k],op);
      checked++;
      registered+=want.types?.length??0;
      implemented+=want.implementations?.length??0;
      diagnosed+=want.diagnostics?.length??0;
      if(!isDeepStrictEqual(got,want)){
        differences.push({label:input.label,op,files:input.files,want,got});
        categories.set(input.label,(categories.get(input.label)??0)+1);
      }
    }
  }
}
console.log('Catalog vs Rust',JSON.stringify({checked,registered,implemented,diagnosed,differences:differences.length}));
if(differences.length){
  writeFileSync('build/catalog-diffs.json',stringify(differences,2)+'\n');
  console.log(Object.fromEntries(categories));
  process.exitCode=1;
}
