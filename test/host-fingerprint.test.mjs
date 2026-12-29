import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import * as fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {loadEngine,openDirectory} from 'mdbase-blood/node';
import {Collection} from 'mdbase-blood/local';
import {fingerprint,verified} from '../lib/local-input.mjs';

const engine=await loadEngine();

function fixture(t) {
  const root=fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','fingerprint-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(join(root,'notes'));
  fs.mkdirSync(join(root,'child'));
  fs.writeFileSync(join(root,'child','mdbase.yaml'),'invalid');
  fs.writeFileSync(join(root,'child','nested.md'),'this is private');
  fs.writeFileSync(join(root,'mdbase.yaml'),'spec_version: "0.3.0"\n');
  for(let n=0;n<140;n++)fs.writeFileSync(join(root,'notes',n+'.md'),'note '+n+'\n');
  return root;
}

test('the fingerprint covers ordered UTF-8 paths and exact bytes including BOM, CRLF and null',t=>{
  const root=fixture(t);
  const read=()=>openDirectory(engine,root).files;
  function compare() {
    const native=spawnSync('build/mdbase',['--host-fingerprint',root],{encoding:'utf8'});
    assert.equal(native.status,0,native.stderr);
    const files=read(),hash=fingerprint(files);
    assert.equal(native.stdout,hash+'\n');
    assert.ok(verified(root,{files,sources:new Map(Object.entries(files)),blocked:new Map()}));
    return hash;
  }
  const initial=compare();
  fs.writeFileSync(join(root,'child/nested.md'),'different child');
  assert.equal(initial,compare());
  for(const path of ['Z.md','🐢.md','Ω.md','\ue000.md','é.md','e\u0301.md'])
    fs.writeFileSync(join(root,path),'\ufeffa\0b\n🎙\r\n');
  const unicode=compare();
  assert.notEqual(initial,unicode);
  fs.writeFileSync(join(root,'é.md'),'\ufeffa\0b\n🎙\n');
  assert.notEqual(unicode,compare());
  assert.notEqual(fingerprint({'a.md':'xy'}),fingerprint({'a.mdx':'y'}));
  const before=read();
  fs.writeFileSync(join(root,'notes/127.md'),'note 128\n');
  assert.equal(verified(root,{files:before,sources:new Map(Object.entries(before)),blocked:new Map()}),false);
});

for(const backend of ['native','wasm']){
  test(backend+' whole-folder commit still detects same-size outside edits and newly discovered files',async t=>{
    const root=fixture(t),c=await Collection.open(root,{backend});
    t.after(()=>c.close());
    const first=await c.get('notes/0.md');
    await c.update(first,{body:'mine\n'});
    const before=fs.statSync(join(root,'notes/139.md'));
    fs.writeFileSync(join(root,'notes/139.md'),'note 000\n');
    fs.utimesSync(join(root,'notes/139.md'),before.atime,before.mtime);
    await assert.rejects(c.update(first,{body:'no'}),{code:'conflict'});
    assert.equal((await c.get('notes/139.md')).body,'note 000\n');
    fs.writeFileSync(join(root,'new.md'),'elsewhere');
    await assert.rejects(c.update(first,{body:'no'}),{code:'conflict'});
    assert.equal((await c.get(first)).body,'mine\n');
    fs.writeFileSync(join(root,'notes/0.md'),'outside');
    await c.update(first,{body:'next'});
    assert.equal((await c.holds()).length,1);
    assert.equal((await c.get(first)).body,'next');
    assert.equal(fs.readFileSync(join(root,'notes/0.md'),'utf8'),'outside');
  });
}
