// Independent observations captured with the pinned Connect runtime. Exact
// tag results must match in order, every bound must contain all real tags.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {loadEngine,nativeEngine} from '../lib/node.mjs';

const directory = '.reference/runtime/conformance/oracle/obsidian-1.12.7/';
const read = name => JSON.parse(readFileSync(directory+name+'.json','utf8'));
const dev = process.argv.includes('--dev');
const engine = dev ? nativeEngine('build/dev') : await loadEngine('native');
const wasm = dev ? undefined : await loadEngine('wasm');
const batch = rows => {
  const got = engine.batch(rows);
  if (wasm) assert.deepEqual(wasm.batch(rows),got);
  return got;
};

let misses = 0;
for (const name of ['common','checkbox','plain-fence','body','nested-code']) {
  const cases = read(name+'-tags.observed').cases;
  const results = batch(cases.map(x=>({op:'bases_source_tags',
    source:x.source ?? '---\ntags: '+JSON.stringify(x.raw_tags)+'\n---\n'+x.body})));
  let exact = 0;
  for (const [i,c] of cases.entries()) {
    const answer = results[i];
    if (answer.exact) exact++;
    if (!Array.isArray(answer.tags) || c.tags.some(tag=>!answer.tags.includes(tag)) ||
          (answer.exact && JSON.stringify(answer.tags)!==JSON.stringify(c.tags)) ||
          (c.qualified && !answer.exact)) {
      if (++misses < 15) console.error(name,c.id,JSON.stringify(c.source??c.body).slice(0,110),c.tags,answer);
      process.exitCode = 1;
    }
  }
  console.log(name,exact,'exact,',cases.length-exact,'bounded');
  if (name === 'nested-code') assert.ok(exact>=300);
  if (name === 'body') assert.ok(exact>=150);
}
assert.equal(misses,0);

