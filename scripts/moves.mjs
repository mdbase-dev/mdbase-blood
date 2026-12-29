// Generate ambiguous windows, including duplicate paths and IDs. Compare
// against the exhaustive reference ranker on sizes it can handle.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';

const dev = process.argv.includes('--dev');
const engines = [nativeEngine(dev ? 'build/dev' : 'build/mdbase')];
if (!dev) engines.push(await wasmEngine(readFileSync('build/mdbase.wasm')));
const oracle = nativeEngine('build/mdbase-oracle');
let seed = 0xb19d2;
const rand = n=>Math.floor((seed=(Math.imul(seed,1664525)+1013904223)>>>0)*n/2**32);
const pick = list=>list[rand(list.length)];
function window(i) {
  const leaf = ['a.md','a.md','task.md','🚀.md','b.md','Ä.md'];
  const body = ['x\ny\nz\nw','x\ny\nz\nw\nu','  x\ny\nz\nw\nu\n','w\ny\nx\nz',
    'x\ny\nz','u\nw\ny\nz','a\nb\nc','\u2003','', 'a\nz\nx\nw\ny\n'];
  const side = prefix=>Array.from({length:rand(13)+1},(_,j)=>{
    const identity = i%7===0 ? 'same' : pick(['A','A','B','C',undefined,undefined]);
    const head = identity ? '---\nid: '+identity+'\n---\n':'';
    return {
      path:prefix+'/'+(i%3?rand(4):j)+'/'+pick(leaf),
      content:head+pick(body),
      file_id:i%5===0?'inode':pick(['X','Y','Z',undefined])
    };
  });
  return {op:'detect_moves',id_field:i%4?'id':undefined,disappeared:side('from'),appeared:side('to')};
}
const total = 2048;
for (let start=0;start<total;start+=64) {
  const rows = Array.from({length:64},(_,i)=>window(start+i));
  const expected = oracle.batch(rows);
  for (const engine of engines) {
    const got = engine.batch(rows);
    for (let i=0;i<rows.length;i++) assert.deepEqual(got[i],expected[i],'move window '+(start+i));
  }
}
console.log(total+'/'+total+' move windows agree with Rust ('+engines.length+' engines)');
