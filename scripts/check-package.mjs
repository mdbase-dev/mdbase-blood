// Package and test exactly what a local installation sees. Do not consult a registry.
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';

const dir = mkdtempSync(resolve('build/package-'));
function run(cmd, args, cwd=dir) {
  return execFileSync(cmd, args, {cwd,encoding:'utf8',timeout:120000,
    stdio:['ignore','pipe','inherit'],env:{...process.env,NODE_PATH:'',npm_config_offline:'true',npm_config_update_notifier:'false'}});
}
try {
  const [pack] = JSON.parse(run('npm',['pack','--json','--ignore-scripts','--pack-destination',dir],'.'));
  const files = pack.files.map(f=>f.path);
  for (const name of ['build/mdbase','build/mdbase.wasm','build/current-helpers.wasm','bin/mdbase-blood.mjs','LICENSE','BLOOD-LICENSE.txt',
                      'PORT-LICENSE.txt','UNICODE-LICENSE.txt','lib/packs.mjs','examples/legacy/mdbase.yaml','examples/legacy/Reading/The Waves.mdx','examples/setup/reading.json','examples/setup/Library.base','examples/setup/starters.json','examples/contracts/Cards/The Waves.md','examples/packs/reading/v2/mdbase-pack.yaml','lib/index.d.mts','lib/node.d.mts','lib/runtime.d.mts','lib/store.d.mts','lib/history-log.mjs','lib/replica.mjs','lib/replica.d.mts','lib/replica-store.mjs',
                      'lib/embedded.mjs','lib/embedded.d.mts','lib/sdk.mjs','lib/sdk.d.mts','lib/sdk/catalog.mjs','lib/sdk/bases.mjs','lib/sdk/holds.mjs','lib/backup.mjs','lib/backup.d.mts','docs/backup.md','lib/replica-store.d.mts','lib/replica-folder.mjs','lib/replica-folder.d.mts','docs/replica.md','examples/replica.mjs','templates/mdbase/README.md','lib/local.d.mts','lib/local-worker.mjs','lib/line-process.mjs','lib/host-env.mjs','lib/stdio.mjs','lib/stdio.d.mts','lib/library-process.mjs','lib/local-adapter.mjs','examples/local.mjs','examples/tasks/_types/task.md','docs/local.md','docs/browser.md','lib/browser.mjs','lib/browser.d.mts','lib/browser-idb.mjs','lib/saved-session.mjs','lib/interop.mjs','lib/interop.d.mts','lib/interop-errors.mjs','lib/profile.mjs','lib/profile.d.mts','lib/cel.mjs','lib/cel.d.mts','lib/workflow.mjs','lib/workflow.d.mts','lib/workflow-schemas.mjs','examples/workflow.mjs','examples/fieldwork.mjs','examples/tasks/Tasks/Print maps.md'])
    assert.ok(files.includes(name), 'Missing '+name);
  for (const f of files) assert.match(f,/^(?:build\/(?:mdbase(?:\.wasm|-local|-data|-engine\.node)?|current-helpers\.wasm|libmdbase\.so)|bin\/mdbase-blood\.mjs|lib\/[\w.-]+\.(?:mjs|d\.mts)|lib\/sdk\/[\w-]+\.mjs|docs\/[\w-]+\.md|templates\/mdbase\/README\.md|examples\/(?:local|fieldwork|workflow|replica)\.mjs|examples\/tasks\/(?:_types\/task|Tasks\/Print maps)\.md|examples\/legacy\/(?:mdbase\.yaml|Definitions\/(?:book|author)\.md|Reading\/The Waves\.mdx|Authors\/Virginia Woolf\.md)|examples\/setup\/(?:reading\.json|starters\.json|Library\.base)|examples\/contracts\/(?:Cards\/The Waves\.md|_contracts\/reading\.md|_types\/book\.md|mdbase\.yaml)|examples\/packs\/reading\/v[12]\/(?:types\/book\.md|mdbase-pack\.yaml)|README\.md|LICENSE|[A-Z]+-LICENSE\.txt|package\.json)$/);
  writeFileSync(join(dir,'package.json'),JSON.stringify({private:true,type:'module'}));
  mkdirSync(join(dir,'notes'));
  copyFileSync('test/consumer.mts',join(dir,'consumer.mts'));
  run('npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund','--no-package-lock','./'+pack.filename]);
  run('tsc',['--module','nodenext','--target','es2022','--lib','es2023,esnext.disposable,dom',
    '--strict','--noUncheckedIndexedAccess','--exactOptionalPropertyTypes','consumer.mts']);
  const embedded=files.includes('build/mdbase-engine.node');
  assert.equal(embedded,existsSync('build/mdbase-engine.node'));
  if(embedded)assert.ok(files.includes('build/libmdbase.so'));
  run(process.execPath,['--no-warnings','consumer.mjs',...(embedded?['embedded']:[])]);
  const peers=run(process.execPath,['--no-warnings','node_modules/mdbase-blood/examples/replica.mjs']);
  assert.match(peers,/2 confirmed edits, 0 pending/);
  assert.equal(files.includes('build/mdbase-data'),existsSync('build/mdbase-data'));
  if (files.includes('build/mdbase-data')) {
    const listing=run('node_modules/mdbase-blood/build/mdbase-data',
      ['--state-dir','profile','--json','-C','hosted','query']);
    assert.ok(JSON.parse(listing).records.some(row=>row.path==='Moved.md'));
  }
  assert.equal(files.includes('build/mdbase-local'),existsSync('build/mdbase-local'));
  if (files.includes('build/mdbase-local')) {
    const local=run(process.execPath,['--no-warnings','node_modules/mdbase-blood/examples/local.mjs','standalone']);
    assert.match(local,/Resolved after reopening The guide has maps/);
  }
  for (const backend of ['native','wasm']) {
    const out=run(process.execPath,['--no-warnings','node_modules/mdbase-blood/examples/local.mjs',backend]);
    assert.match(out,/Resolved after reopening The guide has maps/);
    const survey=run(process.execPath,['node_modules/mdbase-blood/examples/fieldwork.mjs',backend]);
    assert.match(survey,/Review Print maps/);
    const execution=run(process.execPath,['--no-warnings','node_modules/mdbase-blood/examples/workflow.mjs',backend]);
    assert.match(execution,/providerCalls: 1/);
  }
  run(process.execPath,['--input-type=module','-e',`
    import {readFileSync} from 'node:fs';
    import {openWasmSession} from 'mdbase-blood';
    const session = await openWasmSession(readFileSync(new URL(import.meta.resolve('mdbase-blood/mdbase.wasm'))));
    if (session.catalog.records !== 0) throw new Error('assets');
    await session.close();
    const bytes=readFileSync(new URL(import.meta.resolve('mdbase-blood/current-helpers.wasm')));
    const mod=await WebAssembly.compile(bytes);
    const api=new WebAssembly.Instance(mod).exports;
    if(api.mdbase_abi()!==1 || 'mdbase_replay' in api || 'mdbase_session_new' in api)throw new Error('helper exports');
    const put=text=>{
      const buf=Buffer.from(text);
      const ptr=api.alloc(buf.length);
      new Uint8Array(api.memory.buffer,ptr,buf.length).set(buf);
      return [ptr,buf.length];
    };
    const result=api.mdbase_call(...put('info'),...put('{}'));
    const ptr=Number(result>>32n),size=Number(result&0xffffffffn);
    const info=JSON.parse(Buffer.from(api.memory.buffer,ptr,size).toString()).ok;
    api.dealloc(ptr,size);
    if(info.sem.join('.')!=='1.4')throw new Error('current helper version');`]);
  const report = JSON.parse(run('node_modules/.bin/mdbase-blood',['-C','notes','--native','query','--where','priority == 7']));
  assert.deepEqual(report.paths,['Tasks/a.md']);
  renameSync(join(dir,pack.filename),join('build',pack.filename));
  console.log('Verified build/'+pack.filename,pack.size,'bytes,',files.length,'files,',process.platform,process.arch);
} catch(error) {
  if (error.stdout) console.error(error.stdout);
  throw error;
} finally {
  rmSync(dir,{recursive:true,force:true});
}
