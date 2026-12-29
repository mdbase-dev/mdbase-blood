import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,nativeEngine,wasmEngine,openNativeSession,wasmSessions,parse,stringify} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const path='n.md';
const files={[path]:'---\nid: 9007199254740993\nreading: 9007199254740992.0\nlarge: 1.25e26\nnegative: -9.4e19\n---\n'};
const expected={id:9007199254740993n,reading:9007199254740992.0,large:1.25e26,negative:-9.4e19};

for(const [backend,engine,open] of [
  ['native',nativeEngine(binary),f=>openNativeSession(f,{executable:binary})],
  ['wasm',await wasmEngine(bytes),await wasmSessions(bytes)]
])test(backend+' returns wide integer and float tokens distinctly in requests and sessions',async t=>{
  assert.deepEqual(new Collection(engine,files).read(path).frontmatter,expected);
  const db=await open(files);
  t.after(()=>db.close());
  assert.deepEqual((await db.read(path)).frontmatter,expected);
  assert.throws(()=>stringify({...expected}),/Unsafe number in reading/);
  assert.throws(()=>stringify({roundedId:Number(expected.id)}),/Unsafe number/);
  assert.deepEqual(parse(stringify({id:expected.id})),{id:expected.id});
});

for(const [host,exe,flags] of [
  ['native',binary,[]],
  ...process.env.MDBASE_DEV?[]:[['node',process.execPath,['bin/mdbase-blood.mjs']]]
])test(host+' CLI prints a large floating reading beside a lossless integer ID',t=>{
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','numbers-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  writeFileSync(join(dir,path),files[path]);
  const result=spawnSync(exe,[...flags,'-C',dir,'read',path],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(parse(result.stdout).frontmatter,expected);
});

test('parse preserves unsafe integer literals in every JSON position',()=>{
  const wide=['-9223372036854775808','-9007199254740992','9007199254740993','18446744073709551615'];
  for(const raw of wide) {
    const n=BigInt(raw),s='x'+raw;
    assert.equal(parse(raw),n);
    assert.deepEqual(parse(' \n'+raw+'\t'),n);
    assert.deepEqual(parse('['+raw+',0,'+raw+']'),[n,0,n]);
    assert.deepEqual(parse('{"a":'+raw+',"b": [\r'+raw+'\t]}'),{a:n,b:[n]});
    assert.deepEqual(parse('["'+s+'",'+raw+'.0,'+raw+'e0]'),[s,Number(raw),Number(raw)]);
  }
  assert.deepEqual(parse('[9007199254740991, -9007199254740991]'),[Number.MAX_SAFE_INTEGER,Number.MIN_SAFE_INTEGER]);
  assert.throws(()=>parse('{"n":9007199254740993_}'),SyntaxError);
});
