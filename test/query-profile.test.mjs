import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {Collection,openNativeSession,wasmEngine,wasmSessions} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const wasm=await wasmEngine(module);
const files=Object.fromEntries(['mdbase.yaml','_types/task.md'].map(p=>[p,readFileSync('examples/tasks/'+p,'utf8')]));
const create={cold:()=>new Collection(wasm,files),native:()=>openNativeSession(files,{executable}),
  wasm:async()=>(await wasmSessions(module))(files)};
const query={types:['TASK'],where:'priority >= 2 && !(status == "done")',order_by:[{field:'priority',direction:'desc'}]};
for(const [name,open] of Object.entries(create)){
  test(name+' binary keys preserve integer precision, distinct paths, temporal hints and shape',async t=>{
    const db=await open();
    t.after(()=>db.close?.());
    const fields={types:['task'],path:['due']};
    const {keys}=await db.indexKeys([{value:9007199254740992n},{value:9007199254740993n},{value:4},{value:-4},
      {value:'1970-01-01',...fields},{value:'1970-01-01'},{mtime:0},{mtime:-1},{mtime:null},{},{value:null},
      {segments:['a.b']},{segments:['a','b']},{value:[]},{value:{}},{value:[1]},{value:[2]}]);
    assert.ok(keys[0].key<keys[1].key);
    assert.equal(keys[3].key,'00fbcb7fffffffffffffff');
    assert.deepEqual(keys[4],{kind:3,key:keys[6].key,temporal:1});
    assert.equal(keys[5].kind,4);
    assert.equal(keys[7].key,'7fffffffffffffff3b8b87c0');
    assert.deepEqual(keys[8],keys[9]);
    assert.deepEqual(keys[9],keys[10]);
    assert.notEqual(keys[11].path_key,keys[12].path_key);
    assert.equal(keys[13].kind,5);
    assert.equal(keys[14].kind,6);
    assert.deepEqual(keys[15],keys[16]);
    assert.deepEqual((await db.indexKeys(keys.slice(0,4))).keys,keys.slice(0,4));
    const malformed=[{kind:3,key:'80000000000000003b9aca00'},{kind:4,key:'eda080'},
      {kind:2,key:'0100000000000000000001'},{kind:4,key:'0'},{kind:255,key:'ff'},{kind:1,key:'02'}];
    assert.deepEqual((await db.indexKeys(malformed)).keys,malformed.map(()=>({error:'invalid'})));
    assert.deepEqual((await db.indexKeys([{value:'é'},{}],1)).keys,[{error:'too_wide'},{kind:255,key:''}]);
  });
  test(name+' membership proof preserves fallibility, temporal ambiguity and aliases',async t=>{
    const db=await open();
    t.after(()=>db.close?.());
    const profile=await db.profile(query);
    assert.equal(profile.supported,true);
    assert.equal(profile.diagnostics_exact,false);
    assert.deepEqual(profile.types,['task']);
    assert.equal(profile.predicate.terms[0].value.key,'0204338000000000000000');
    assert.equal(profile.predicate.terms[1].kind,'not');
    assert.deepEqual(profile.order,[{direction:'desc',column:{source:'effective',keys:['priority']}}]);
    assert.equal((await db.profile({where:'due == "2026-05-01"'})).reason,'field');
    assert.equal((await db.profile({where:'record.status != "done"'})).reason,'expression');
    assert.equal((await db.profile({where:'has(file.mtime)'})).diagnostics_exact,true);
    assert.equal((await db.profile({where:'record.status == null'})).reason,'field');
    assert.equal((await db.profile({order_by:[{field:'score'}],select:[{name:'score',expr:'priority+1'}]})).reason,'order');
    assert.equal((await db.profile({types:['missing']})).predicate.kind,'none');
    assert.equal((await db.profile({types:Array(65).fill('Task')})).reason,'budget');
    assert.equal((await db.profile({types:['K']})).reason,'types');
  });
}
test('profile CLI agrees with the portable API',()=>{
  const expected=new Collection(wasm,files).profile(query);
  const commands=[[executable,[]]];
  if(!process.env.MDBASE_DEV)commands.push([process.execPath,['bin/mdbase-blood.mjs']]);
  for(const [cmd,prefix] of commands){
    const res=spawnSync(cmd,[...prefix,'-C','examples/tasks','profile','--type','TASK','--where',query.where,'--sort=-priority'],{encoding:'utf8'});
    assert.equal(res.status,0,res.stderr);
    assert.deepEqual(JSON.parse(res.stdout),expected);
  }
});
