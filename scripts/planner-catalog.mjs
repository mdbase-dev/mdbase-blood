#!/usr/bin/env node
// Check the two sides of the resident planner protocol together. The
// Rust replay checks each focused decision, a second complete view and
// the original Core decision, including the diagnostics on rejection.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {instantiate} from '../lib/wasm.mjs';
import {wasmTransport} from '../lib/session.mjs';

async function serve(mode) {
  const bytes=await readFile(process.env.MDBASE_CATALOG_WASM || 'build/mdbase.wasm');
  const start=async()=>wasmTransport(await instantiate(bytes));
  let session=await start(), refs=0;
  try {
    for await(let line of createInterface({input:process.stdin,crlfDelay:Infinity})){
      const request=JSON.parse(line);
      if(mode==='legacy') {
        // Simulate a worker that does not acknowledge the extension.
        assert.equal(request.catalog_ref,null);
        delete request.remember_catalog;
        delete request.catalog_ref;
        line=JSON.stringify(request);
      }
      // Each focused call is followed by a full audit with separate
      // counters. Drop the session on the next focused call.
      const inject=request.catalog_ref && ++refs===2;
      if(inject){
        assert.deepEqual(Object.keys(request.state.files),['Tasks/a.md']);
        if(mode==='restart'){
          session.close();
          session=await start();
        }
      }
      let result=session.command(line);
      if(inject && mode==='wrong'){
        result=JSON.stringify({...JSON.parse(result),catalog_tag:'sha256:'+'0'.repeat(64)});
      }
      if(!process.stdout.write(result+'\n'))await once(process.stdout,'drain');
    }
  } finally {
    session.close();
  }
}

function requests(limit=12){
  const rows=[];
  const config='spec_version: 0.3.0\n# '+ 'Observation 🧭 '.repeat(1024)+'\n';
  for(const kind of ['string','integer','string']){
    const schema='---\nkind: mdbase.type\nname: task\nversion: 1\nmatch:\n  path_glob: "Tasks/**"\n'+
      'schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      count: {type: '+kind+'}\n---\n';
    for(const count of ['5','7','8','9']){
      const files={'mdbase.yaml':config,'_types/task.md':schema,'Tasks/a.md':'---\ncount: '+count+'\n---\n'};
      const op={op:'update',id:'a',patch:{count:'many'}};
      const state={files,ids:{a:'Tasks/a.md'}};
      rows.push(JSON.stringify({request:{state,mutations:[{source:'api',stage:'submit',ops:[op]}]}}));
    }
  }
  return rows.slice(0,limit).join('\n')+'\n';
}

function replay(label,target,command,mode) {
  const args=[target,'--probe'];
  if(command)args.push(command);
  const run=spawnSync('build/history-bridge',args,{
    input:requests(mode==='wrong'?2:12),encoding:'utf8',
    env:{...process.env,MDBASE_CATALOG_TEST:mode || ''},
  });
  if(run.error)throw run.error;
  if(mode==='wrong'){
    assert.notEqual(run.status,0);
    assert.match(run.stderr,/wrong catalog in planner reply/);
    return;
  }
  assert.equal(run.status,0,run.stderr+' '+run.stdout.slice(0,1024));
  assert.equal(run.stdout,'');
  const stats=JSON.parse(run.stderr);
  assert.equal(stats.exact,12);
  assert.equal(stats.rejected,4);
  assert.equal(stats.catalog_misses,mode==='restart'?1:0);
  assert.equal(stats.catalog_refs,mode==='legacy'?0:9);
  console.log(label,stats.exact,'decisions,',stats.catalog_refs,'references,',stats.catalog_misses,'misses,',stats.sent_bytes,'bytes');
  return stats;
}

if(process.argv[2]==='--session'){
  await serve(process.env.MDBASE_CATALOG_TEST);
}else{
  const proxy=fileURLToPath(import.meta.url);
  const native=replay('native','native',process.env.MDBASE_CATALOG_NATIVE);
  if(!process.argv.includes('--native-only')){
    replay('embedded','embedded');
    replay('wasm','wasm',process.env.MDBASE_CATALOG_WASM);
    const full=replay('no acknowledgement','native',proxy,'legacy');
    const restarted=replay('lost session','native',proxy,'restart');
    assert.ok(native.sent_bytes*3<full.sent_bytes);
    assert.ok(native.sent_bytes<restarted.sent_bytes && restarted.sent_bytes<full.sent_bytes);
    replay('wrong acknowledgement','native',proxy,'wrong');
    console.log('Mismatched catalog reply rejected');
  }
}
