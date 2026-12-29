import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,openNativeSession,wasmSessions,nativeEngine,wasmEngine} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const engines={native:nativeEngine(binary),wasm:await wasmEngine(bytes)};
const sessions={native:f=>openNativeSession(f,{executable:binary}),wasm:await wasmSessions(bytes)};
const config='spec_version: 0.3.0\nsettings:\n  types_folder: Definitions/Kinds\n';
const source='---\nkind: mdbase.type\nname: Édition\nversion: 1\n'+
 'schema: {dialect: json-schema-2020-12, value: {type: object}}\n'+
 'collection: {read_defaults: {language: fr}}\n---\n\nA published edition.\n';
const path='Definitions/Kinds/Édition.md',note='Books/The Trial.md';
const files={'mdbase.yaml':config,[note]:'---\ntype: édition\n---\n# The Trial\n'};
const invalid=source.replace('version: 1','lifecycle: {on_update: {set: {edited: {now: false}}}}');
const catalog={op:'catalog'};

for(const [backend,open] of Object.entries(sessions)){
  test(backend+' derives type paths, validates definitions and refreshes existing notes on commit',async t=>{
    const engine=engines[backend];
    const db=await open(files);
    t.after(()=>db.close());
    const cold=new Collection(engine,files);
    assert.deepEqual(await db.newTypeFile(source),{valid:true,name:'Édition',path});
    assert.deepEqual(cold.newTypeFile(invalid),await db.newTypeFile(source));
    assert.deepEqual(cold.inspectCatalog(),await db.inspectCatalog());
    const version=db.version;
    const rejected=await db.plan({op:'create_type',doc:invalid});
    assert.equal(rejected.valid,false);
    assert.equal(rejected.results[0].issues[0].code,'invalid_type');
    assert.deepEqual(rejected.changes,{});
    const preview=await db.createType(source,{dry_run:true});
    assert.deepEqual(preview.catalog.types,['Édition']);
    assert.equal(db.version,version);
    assert.deepEqual((await db.inspectCatalog()).types,[]);
    assert.deepEqual(await db.createType(source),cold.createType(source));
    assert.deepEqual(await db.snapshot(),{...files,[path]:source});
    assert.equal((await db.read(note)).effective_frontmatter.language,'fr');
    assert.deepEqual((await db.query({types:['ÉDITION']})).paths,[note]);
    const again=await db.plan({op:'create_type',doc:source.replace('Édition','édition')});
    assert.equal(again.valid,false);
    assert.equal(again.results[0].error.reason,'type_conflict');
    assert.equal(again.results[0].error.details,path);
    assert.deepEqual(await db.snapshot(),{...files,[path]:source});
  });

  test(backend+' refuses an invalid registry without losing valid definitions or loading broken siblings',()=>{
    const schema=readFileSync('examples/contracts/_contracts/reading.md','utf8');
    const book=readFileSync('examples/contracts/_types/book.md','utf8');
    const proposed={'_contracts/book.md':schema,'_types/book.md':book,'_types/invalid.md':invalid};
    const load=assets=>engines[backend]({op:'collection',files:assets,operations:[catalog]}).results[0];
    const result=load(proposed);
    assert.equal(result.valid,false);
    assert.equal(result.config_valid,true);
    assert.deepEqual(result.types,['book']);
    assert.equal(result.implementations.length,1);
    assert.equal(result.diagnostics[0].path,'_types/invalid.md');
    const bad=load({...proposed,'_types/book.md':book.replace('title: book.name','title: name').replace('finished: read','finished: missing')});
    assert.equal(bad.implementations.length,0);
    assert.equal(bad.diagnostics.filter(d=>d.type==='book'&&d.details.contract==='demo.reading').length,2);
    const conflict=load({...proposed,'_contracts/copy.md':schema,'_contracts/other.md':schema.replace('type: string','type: integer')});
    assert.deepEqual(conflict.contracts,[]);
    assert.deepEqual(conflict.implementations,[]);
    assert.deepEqual(conflict.diagnostics.map(d=>d.code),['invalid_type','data_contract_conflict','data_contract_not_found']);
  });
}
for(const [host,exe,flags] of [
  ['native',binary,[]],
  ...process.env.MDBASE_DEV?[]:[['node',process.execPath,['bin/mdbase-blood.mjs']]]
])test(host+' CLI derives a configured path and creates the file only on explicit apply',t=>{
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','catalog-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'mdbase.yaml'),config);
  const cli=(input,...args)=>{
    const r=spawnSync(exe,[...flags,'-C',dir,...args],{input,encoding:'utf8'});
    assert.equal(r.signal,null);
    assert.ok([0,1,2].includes(r.status),r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(cli(source,'type-path','-'),{valid:true,name:'Édition',path});
  assert.equal(cli(invalid,'create-type','-','--apply').valid,false);
  assert.equal(cli(source,'create-type','-').changes[path],source);
  assert.equal(existsSync(join(dir,path)),false);
  assert.equal(cli(source,'create-type','-','--apply').valid,true);
  assert.equal(readFileSync(join(dir,path),'utf8'),source);
  assert.deepEqual(cli('','catalog').types,['Édition']);
  assert.equal(cli('','type','édition').type.name,'Édition');
  assert.equal(cli(source,'create-type','-','--apply').valid,false);
});

for(const [backend,open] of Object.entries(sessions)){
  test(backend+' refreshes inferred membership only when a replacement catalog is accepted',async t=>{
    const p='Books/The Trial.md',key='_types/edition.md';
    const rule=source.replace('version: 1','version: 1\nmatch:\n  fields_present: [title]\n  where: {title: {matches: "^The "}}\n  expr: file.path.startsWith("Books/") && raw.edition == 1');
    const db=await open({[key]:rule,[p]:'---\ntitle: The Trial\nedition: 1\n---\n'});
    t.after(()=>db.close());
    const read=async()=>[(await db.query({types:['édition']})).paths,(await db.read(p)).effective_frontmatter.language];
    assert.deepEqual(await read(),[[p],'fr']);
    const bad=await db.sync({[key]:rule.replace('edition == 1','edition == size(file)')});
    assert.equal(bad.valid,false);
    assert.equal(bad.catalog.diagnostics[0].code,'nondeterministic_match');
    assert.deepEqual(await read(),[[p],'fr']);
    const revision=(await db.readResource(key)).revision;
    const v2=rule.replace('edition == 1','edition == 2');
    await db.putResource(key,v2,{base_revision:revision});
    assert.deepEqual(await read(),[[],undefined]);
    await db.update(p,{edition:2});
    assert.deepEqual(await read(),[[p],'fr']);
    assert.equal((await db.sync({[key]:v2.replace('^The ','^A ')})).valid,true);
    assert.deepEqual(await read(),[[],undefined]);
  });
}
