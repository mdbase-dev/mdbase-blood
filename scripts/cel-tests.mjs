// The only substitution is the module loaded by the upstream test. Keep
// the bytes, fixture paths and assertions of the test itself unchanged.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

const path=resolve(execFileSync('scripts/cel-source',{encoding:'utf8'}).trim());
const root=resolve('build/cel-tests');
const binary=resolve('build',process.argv.includes('--dev')?'dev':'mdbase');
const spec=readFileSync(path+'/test/activation.test.mjs');
const names=['applyReadDefaults','buildFileActivation','buildRecordActivation','buildWorkflowActivation',
  'evaluateTemplate','extractBodyTags','extractTags','hasTag','inFolder','RESERVED_NAMES',
  'withMissingFieldsAsNull','evaluateCel','evaluateExpressionValueTemplate','normalizeCelValue','dates','parseMarkdownRecord'];
const adapter=[
  "import {readFileSync} from 'node:fs';",
  "import {nativeEngine,wasmEngine} from 'mdbase-blood/node';",
  "import {createCelHost} from 'mdbase-blood/cel';",
  "const path="+JSON.stringify(binary)+";",
  "const raw=process.env.CEL_ENGINE==='native'?nativeEngine(path):await wasmEngine(readFileSync(path+'.wasm'));",
  "const ops=new Set();",
  "const api=createCelHost(input=>{ops.add(input.command);return raw(input);});",
  "export const {"+names.join(',')+"}=api;",
  "process.on('exit',()=>console.log('CEL commands',Array.from(ops).sort().join(',')));",
].join('\n')+'\n';
mkdirSync(root+'/test',{recursive:true});
mkdirSync(root+'/dist',{recursive:true});
writeFileSync(root+'/test/activation.test.mjs',spec);
writeFileSync(root+'/dist/index.js',adapter);
const contract=root+'/consumer.mts';
writeFileSync(contract,[
  "import {createCelHost} from 'mdbase-blood/cel';",
  "import type {Engine} from 'mdbase-blood';",
  "declare const engine:Engine;",
  "const host:typeof import("+JSON.stringify(path+'/dist/index.js')+")=createCelHost(engine);",
].join('\n')+'\n');
execFileSync(path+'/node_modules/.bin/tsc',['--ignoreConfig','--noEmit','--target','es2022','--module','nodenext',
  '--strict','--exactOptionalPropertyTypes','--noUncheckedIndexedAccess','--lib','es2023,esnext.disposable,dom',contract],
  {stdio:'inherit'});
console.log('Strict TypeScript check against the standalone CEL module passed');
let count;
for(const kind of ['reference','native','wasm']){
  const file=(kind==='reference'?path:root)+'/test/activation.test.mjs';
  assert.ok(spec.equals(readFileSync(file)));
  const run=spawnSync(process.execPath,['--test','--test-reporter=tap',file],
    {encoding:'utf8',timeout:120000,env:{...process.env,CEL_ENGINE:kind}});
  if(run.error)throw run.error;
  const total=Number(run.stdout.match(/^# tests (\d+)$/m)?.[1]);
  const passed=Number(run.stdout.match(/^# pass (\d+)$/m)?.[1]);
  count??=total;
  if(!total||total!==count||total!==passed||run.status!==0){
    process.exitCode=1;
    process.stderr.write(run.stderr+run.stdout);
  }else if(kind!=='reference')assert.match(run.stdout,/CEL commands evaluate,file,parse/);
  console.log(kind,passed+'/'+total,'unchanged CEL host tests');
}
