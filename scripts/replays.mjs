// Compare complete UTF-8 including the replay digest, map order and floats.
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadReplay } from '../lib/wasm.mjs';
import assert from 'node:assert/strict';

const directory = '.reference/runtime/conformance/determinism/';
const options = process.argv.slice(2);
const dev = options.includes('--dev');
const patterns = options.filter(s=>!s.startsWith('--'));
const selected = readdirSync(directory).filter(x=>x.endsWith('.log')).map(x=>x.slice(0,-4))
  .filter(name=>!patterns.length || patterns.some(p=>new RegExp(p).test(name))).sort();
if (!selected.length) throw Error('No replays selected');
const wasm = dev ? undefined : await loadReplay(readFileSync('build/mdbase.wasm'));
let total = 0, failed = 0;
for (const name of selected) {
  const base = directory+name;
  const input = readFileSync(base+'.log','utf8');
  const run = program => execFileSync('build/'+program,{input,maxBuffer:256<<20});
  const expected = readFileSync(base+'.expected.json');
  if (!dev && existsSync('build/mdbase-oracle')) assert.ok(run('mdbase-oracle').equals(expected),'Rust drift: '+name);
  const native = run(dev?'dev':'mdbase');
  if (wasm) assert.ok(native.equals(wasm(input)), 'WASM mismatch: '+name);
  const count = JSON.parse(expected).results.length;
  total += count;
  if (native.equals(expected)) {
    console.log(name, count+'/'+count);
    continue;
  }
  process.exitCode = 1;
  const got = native.toString().split('\n').slice(1);
  const want = expected.toString().split('\n').slice(1);
  const entries = input.split('\n').filter(s=>s.trim() && !s.trim().startsWith('#'));
  const errors = [];
  for (let i=0; i<count; i++) {
    if (want[i] === got[i]) continue;
    errors.push(i+1);
    if (errors.length > 4) continue;
    let offset = 0;
    while (offset < want[i].length && want[i][offset] === got[i]?.[offset]) offset++;
    console.error(name, i+1, entries[i]?.slice(0,160));
    console.error('want @'+offset, want[i].slice(Math.max(0,offset-35),offset+112));
    console.error('got  @'+offset, got[i]?.slice(Math.max(0,offset-35),offset+112));
  }
  failed += errors.length;
  writeFileSync('build/'+name+'.actual.json',native);
  console.log(name,(count-errors.length)+'/'+count,'failed',errors.slice(0,32).join(',') || 'envelope');
}
console.log(dev?'dev':'native + WASM', total-failed+'/'+total, selected.length+' logs');
