// Run the actual reference tests, substituting just the imports under test.
// First use the original runtime with Blood clients, then use both Blood ports.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {getRuntimeRecordSchemas,RUNTIME_RECORD_CONTRACTS} from 'mdbase-blood/workflow';

const dir=resolve('build/workflow-tests');
mkdirSync(dir,{recursive:true});
// registerHooks sees Node's canonical parent URL, even in a second
// compiler checkout sharing a symlinked copy of the same references.
const root=realpathSync(execFileSync('scripts/workflow-source',{encoding:'utf8'}).trim());
const baseline=await import(pathToFileURL(root+'/runtime-contracts/dist/index.js'));
assert.deepEqual(getRuntimeRecordSchemas(),baseline.getRuntimeRecordSchemas());
assert.deepEqual(RUNTIME_RECORD_CONTRACTS,baseline.RUNTIME_RECORD_CONTRACTS);
console.log('Runtime pack schemas and identifiers match all ten records');
const types=resolve(dir,'contract.mts');
writeFileSync(types,[
  "import type {RuntimeAdmissionInput,RuntimePolicy,RuntimeWorkflow,RuntimeRecordValidationResult,RuntimeAdmissionResult,RuntimePreflightResult} from "+JSON.stringify(root+'/runtime-contracts/dist/index.js')+";",
  "import type {RuntimeExecutionResult} from "+JSON.stringify(root+'/runtime-executor/dist/index.js')+";",
  "import type {Engine} from 'mdbase-blood';",
  "import type {ProfileClient} from 'mdbase-blood/interop';",
  "import {createWorkflowRuntime} from 'mdbase-blood/workflow';",
  "declare const engine:Engine, input:RuntimeAdmissionInput, client:ProfileClient;",
  "const api=createWorkflowRuntime(engine);",
  "const validation:RuntimeRecordValidationResult=api.validateRuntimeRecord(input.workflow);",
  "const plan:Promise<RuntimePreflightResult>=api.preflightWorkflow(input.workflow,input.bridge,input.policy);",
  "const admission:Promise<RuntimeAdmissionResult>=api.admitWorkflow(input);",
  "const execution:Promise<RuntimeExecutionResult>=api.executeRuntimeEvent({...input,client});",
].join('\n')+'\n');
execFileSync(root+'/runtime-contracts/node_modules/.bin/tsc',['--ignoreConfig','--noEmit','--target','es2022',
  '--lib','es2023,esnext.disposable,dom','--module','nodenext','--strict',
  '--exactOptionalPropertyTypes','--noUncheckedIndexedAccess',types],{stdio:'inherit'});
console.log('Upstream runtime admission, preflight, record validation and execution types passed');
const binary=resolve('build',process.argv.includes('--dev')?'dev':'mdbase');
const file=name=>resolve(dir,name+'.mjs');
const targets=['runtime-contracts','runtime-executor'];
const tests=targets.map(p=>root+'/'+p+'/test/runtime.test.mjs');
const overrides=Object.fromEntries(tests.map(p=>[pathToFileURL(p).href,true]));
const adapter=[
  "import {nativeEngine,wasmEngine} from 'mdbase-blood/node';",
  "import {createInteropProfile} from 'mdbase-blood/interop';",
  "import {createWorkflowRuntime} from 'mdbase-blood/workflow';",
  "import {readFileSync} from 'node:fs';",
  'const path='+JSON.stringify(binary)+';',
  "const raw=process.env.WORKFLOW_ENGINE==='native'?nativeEngine(path):await wasmEngine(readFileSync(path+'.wasm'));",
  "const seen=new Set();",
  "function engine(input){seen.add(input.op==='workflow'?'workflow.'+input.command:input.op);return raw(input);}",
  "process.on('exit',()=>console.log('Blood operations',Array.from(seen).join(',')));",
  "export const {InMemoryInteropBridge,inlineSchema,InteropError,ActionHandlerError,contractDigest,portableDigest}=createInteropProfile(engine);",
  "export const {validateRuntimeRecord,admitWorkflow,preflightWorkflow,executeRuntimeEvent}=createWorkflowRuntime(engine);",
];
writeFileSync(file('blood'),adapter.join('\n')+'\n');
const registration=[
  "import {registerHooks} from 'node:module';",
  "const users="+JSON.stringify(overrides)+";",
  "const url=new URL('./blood.mjs',import.meta.url).href;",
  "registerHooks({resolve(id,ctx,next){",
  "  if(users[ctx.parentURL]&&(id==='@callumalpass/mdbase-interop'||",
  "    (process.env.WORKFLOW_LAYER==='both'&&id==='../dist/index.js')))return {url,shortCircuit:true};",
  "  return next(id,ctx);",
  "}});",
];
writeFileSync(file('imports'),registration.join('\n')+'\n');
let count;
for(const [backend,layer] of [['reference','original'],['native','bridge'],['wasm','bridge'],['native','both'],['wasm','both']]){
  const args=backend==='reference'?[]:['--import',file('imports')];
  const run=spawnSync(process.execPath,[...args,'--test','--test-concurrency=1','--test-reporter=tap',...tests],
    {encoding:'utf8',timeout:150000,env:{...process.env,WORKFLOW_ENGINE:backend,WORKFLOW_LAYER:layer}});
  if(run.error)throw run.error;
  const total=Number(run.stdout.match(/^# tests (\d+)$/m)?.[1]);
  const passed=Number(run.stdout.match(/^# pass (\d+)$/m)?.[1]);
  count??=total;
  if(run.status!==0||!total||total!==count||passed!==total){
    process.exitCode=1;
    process.stderr.write(run.stderr+run.stdout);
  }
  if(backend!=='reference'){
    const seen=new Set([...run.stdout.matchAll(/^# Blood operations (.+)$/gm)].flatMap(match=>match[1].split(',')));
    for(const op of layer==='bridge'?['interop']:['interop','schema_check','workflow.preflight','workflow.admit','workflow.start','workflow.authority','workflow.resume'])
      assert.ok(seen.has(op),'The upstream tests did not reach Blood operation '+op);
  }
  console.log(backend,layer,passed+'/'+total);
}
