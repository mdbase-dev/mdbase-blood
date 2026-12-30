// Feed the upstream package's byte-identical tests to its own implementation
// and to both transport bindings. No changes to fixtures, assertions or clocks.
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';

const root=fileURLToPath(new URL('../',import.meta.url));
const original=resolve(root,execFileSync('./scripts/interop-source',{cwd:root,encoding:'utf8'}).trim());
const spec=readFileSync(resolve(original,'test/bridge.test.mjs'));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const dev=process.argv.includes('--dev');
const check=resolve(root,'build/interop-tests/contract.mts');
mkdirSync(resolve(root,'build/interop-tests'),{recursive:true});
writeFileSync(check,[
  "import type {InteropClient, BridgeDescription, InMemoryInteropBridgeOptions} from "+JSON.stringify(resolve(original,'dist/index.js'))+";",
  "import {createInteropProfile} from 'mdbase-blood/interop';",
  "import type {Engine} from 'mdbase-blood';",
  "declare const engine:Engine, options:InMemoryInteropBridgeOptions;",
  "const bridge=new (createInteropProfile(engine).InMemoryInteropBridge)(options);",
  "const client:InteropClient=bridge.connect({application:'test',implementation:'test',version:'1.0.0'});",
  "const observed:BridgeDescription=bridge.describe();",
].join('\n')+'\n');
execFileSync(resolve(original,'node_modules/.bin/tsc'),['--ignoreConfig','--noEmit','--target','es2022',
  '--lib','es2023,esnext.disposable,dom','--module','nodenext','--strict',
  '--exactOptionalPropertyTypes','--noUncheckedIndexedAccess',check],{cwd:root,stdio:'inherit'});
console.log('Upstream options, client and description types passed');
const results=[];
for(const backend of ['reference','native','wasm']) {
  const dir=backend==='reference'?original:resolve(root,'build/interop-tests',backend);
  const path=resolve(dir,'test/bridge.test.mjs');
  if(dir!==original) {
    mkdirSync(resolve(dir,'test'),{recursive:true});
    mkdirSync(resolve(dir,'dist'),{recursive:true});
    writeFileSync(path,spec);
    const program=[
      "import {readFileSync} from 'node:fs';",
      "import {nativeEngine,wasmEngine} from 'mdbase-blood/node';",
      "import {createInteropProfile} from 'mdbase-blood/interop';",
      "const binary=new URL('../../../"+(dev?'dev':'mdbase')+(backend==='wasm'?'.wasm':'')+"',import.meta.url);",
      'const engine='+(backend==='native'?'nativeEngine(binary);':'await wasmEngine(readFileSync(binary));'),
      'export const { InMemoryInteropBridge, InteropError, ActionHandlerError, contractDigest }=createInteropProfile(engine);',
    ];
    writeFileSync(resolve(dir,'dist/index.js'),program.join('\n')+'\n');
  }
  if(!readFileSync(path).equals(spec))throw new Error('Unexpected upstream test change');
  const run=spawnSync(process.execPath,['--test','--test-reporter=tap',path],{cwd:root,encoding:'utf8',timeout:120_000});
  if(run.error)throw run.error;
  if(run.status!==0){process.stderr.write(run.stderr+run.stdout);process.exitCode=1;}
  const count=Number(run.stdout.match(/^# tests (\d+)$/m)?.[1]);
  const passed=Number(run.stdout.match(/^# pass (\d+)$/m)?.[1]);
  console.log(backend,passed+'/'+count,'test sha256:'+digest(spec));
  if(!count||passed!==count)process.exitCode=1;
  results.push(count);
}
if(new Set(results).size!==1)throw new Error('Upstream test counts changed');
