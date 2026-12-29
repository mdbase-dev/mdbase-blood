import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadReplay } from '../lib/wasm.mjs';

const run = (name, input) => execFileSync('build/' + name, { input, maxBuffer: 128 << 20, encoding: 'utf8' });
const wasm = await loadReplay(readFileSync('build/mdbase.wasm'));
const byWasm = input => new TextDecoder('utf-8', { fatal: true }).decode(wasm(input));

export function compare(name, input, expected) {
  if (existsSync('build/mdbase-oracle')) {
    const oracle = run('mdbase-oracle', input);
    if (expected !== undefined) assert.equal(oracle, expected, 'Rust/golden drift');
    expected = oracle;
  }
  if (expected === undefined) throw Error("Run make oracle first");
  const native = run('mdbase', input);
  const fromWasm = byWasm(input);
  assert.equal(native, fromWasm, 'Native/WASM mismatch for ' + name);
  const got = JSON.parse(native);
  const want = JSON.parse(expected);
  const lines = input.split('\n').filter(s => s.trim() && !s.trim().startsWith('#'));
  assert.equal(got.results.length, want.results.length, 'result count');
  const chunks = native.split('\n');
  const refs = expected.split('\n');
  let diffs = 0;
  for (let i = 0; i < want.results.length; i++) {
    if (chunks[i+1] === refs[i+1]) continue;
    if (diffs < 6) {
      console.error(name, i+1, lines[i]?.slice(0,250));
      console.error('expected',refs[i+1].slice(0,500));
      console.error('actual  ',chunks[i+1].slice(0,500));
    }
    diffs++;
  }
  console.log(name, (got.results.length - diffs) + '/' + got.results.length,
    'exact results, native = WASM, digest', got.digest, 'expected', want.digest);
  if (native !== expected) {
    if (!diffs) console.error('Envelope mismatch', chunks[0], refs[0]);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  for (const name of ['core']) {
    compare(name, readFileSync('fixtures/' + name + '.log','utf8'),
      readFileSync('fixtures/' + name + '.expected.json','utf8'));
  }
  // Empty input, output buffer retry, and a second call on one instance.
  for (const s of ['', '[]\n'.repeat(64), '{op:path_key,path:hello}']) {
    assert.equal(byWasm(s), run('mdbase', s));
  }
}
