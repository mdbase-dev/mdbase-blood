import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {Collection,loadEngine,openSession} from '../lib/node.mjs';
const root='examples/contracts';
const files=Object.fromEntries(readdirSync(root,{recursive:true}).filter(p=>/\.(md|yaml)$/.test(p))
  .map(p=>[p,readFileSync(join(root,p),'utf8')]));
const selection={contract:'demo.reading',version:'1.0.0'};
const ref='demo.reading@1.0.0',path='Cards/The Waves.md',type='_types/book.md';
const guarded=view=>({if_revision:view.revision,if_contract_digest:view.contract_digest,if_implementation_digest:view.implementation_digest});

for(const backend of ['native','wasm']){
  test(backend+' maps, edits, creates and rejects stale record and catalog revisions',async t=>{
    const db=await openSession(files,{backend}),cold=new Collection(await loadEngine(backend),files);
    t.after(()=>db.close());
    const view=await db.getContract(path,selection);
    assert.deepEqual(view.fields,{title:'The Waves',tags:['fiction'],finished:false});
    assert.deepEqual(view,cold.getContract(path,{...selection,type:'BOOK'}));
    const fields={title:'The Waves (annotated)',finished:true,pages:227},opts={...guarded(view),unset:['/tags']};
    const before=db.version;
    const mapping=await db.mapContractWrite(selection,fields,{path,unset:opts.unset});
    assert.deepEqual(mapping.patch,{book:{name:fields.title,length:227,edition:1931},read:true});
    assert.deepEqual(mapping.unset,['topics']);
    assert.deepEqual(mapping.base,[{key:'book',observed:{name:'The Waves',edition:1931}}]);
    const preview=await db.updateContractRecord(path,selection,fields,{...opts,dry_run:true});
    assert.equal(preview.dry_run,true);
    assert.equal(db.version,before);
    assert.deepEqual(await db.snapshot(),files);
    for (const guard of ['if_contract_digest','if_implementation_digest','if_revision']){
      await assert.rejects(db.updateContractRecord(path,selection,fields,{...opts,[guard]:'other'}),/concurrent_modification/);
      assert.equal(db.version,before);
    }
    const saved=await db.updateContractRecord(path,selection,fields,opts);
    assert.deepEqual(saved,cold.updateContractRecord(path,selection,fields,opts));
    assert.equal(saved.document,preview.document);
    assert.deepEqual(saved.contract_record.fields,fields);
    assert.deepEqual(saved.mapping,mapping);
    assert.match(saved.document,/shelf: Window/);
    assert.equal(saved.body,'\nNotes on the opening.\n');
    assert.equal(saved.frontmatter.read,true);
    assert.ok(!Object.hasOwn(saved.frontmatter,'title'));
    assert.equal(db.version,before+1);
    assert.equal((await db.query({where:'read == true'})).paths[0],path);
    await assert.rejects(db.updateContractRecord(path,selection,{title:'~stale~'},opts),/concurrent_modification/);
    const newPath='Cards/Orlando.md',other=await db.createContractRecord(newPath,selection,{title:'Orlando'},{body:'Notes.\n'});
    assert.equal(other.body,'Notes.\n');
    assert.deepEqual(other.contract_record.fields,{title:'Orlando',finished:false});
    assert.deepEqual(other.frontmatter,{type:'book',book:{name:'Orlando'}});
    assert.deepEqual(other.mapping.base,[]);
    const newType=files[type].replace('version: 1','version: 2');
    await db.sync({[type]:newType});
    await assert.rejects(db.updateContractRecord(newPath,selection,{pages:64},guarded(other.contract_record)),/implementation_digest/);
    assert.equal((await db.read(newPath)).document,other.document);
    const fresh=await db.getContract(newPath,selection);
    assert.notEqual(fresh.implementation_digest,other.contract_record.implementation_digest);
    assert.equal(fresh.contract_digest,other.contract_record.contract_digest);
  });

  test(backend+' rejects hidden local changes, unmapped fields and invalid projections without leaking partial writes',async t=>{
    const note='plain.md',plain='---\nshelf: A\n---\nOriginal.\n';
    const db=await openSession({...files,[note]:plain},{backend});
    t.after(()=>db.close());
    const before=db.version;
    await assert.rejects(db.getContract(path,{...selection,version:'^1.0.0'}),/invalid_request/);
    await assert.rejects(db.updateContractRecord(note,selection,{title:'Card'}),/data_contract_not_implemented/);
    await assert.rejects(db.updateContractRecord(path,selection,{shelf:'hidden'}),/data_contract_field_unmapped/);
    await assert.rejects(db.updateContractRecord(path,selection,{}, {patch:{shelf:'hidden'}}),/invalid_request/);
    await assert.rejects(db.mapContractWrite(selection,{title:'x'},{unset:['title'],path}),/invalid_request/);
    await assert.rejects(db.mapContractWrite(selection,{title:'x'},{unset:Array(257).fill('title'),path}),/too_large/);
    await assert.rejects(db.mapContractWrite(selection,{title:'x'},{unset:['pages']}),/invalid_request/);
    await assert.rejects(db.updateContractRecord(note,selection,{title:123},{promote:true}),/data_contract_record_invalid/);
    const batch=await db.run([
      {op:'update_contract_record',...selection,path,fields:{title:'Discarded'}},
      {op:'update_contract_record',...selection,path,fields:{pages:-2}}
    ]);
    assert.equal(batch.valid,false);
    assert.equal(batch.results[1].error.reason,'data_contract_record_invalid');
    assert.equal(batch.results[1].issues[0].field,'pages');
    assert.equal(db.version,before);
    assert.equal((await db.read(path)).document,files[path]);
    assert.equal((await db.read(note)).document,plain);
    const result=await db.updateContractRecord(note,selection,{title:'Card'},{promote:true});
    assert.equal(result.frontmatter.shelf,'A');
    assert.equal(result.frontmatter.type,'book');
    assert.deepEqual(result.mapping.base,[{key:'book'},{key:'type'}]);
    assert.equal(result.body,'Original.\n');
  });
}

function cli(host,dir,args,{status=0,input}={}) {
  const [program,...prefix]=host==='standalone'?['build/mdbase']:[process.execPath,'bin/mdbase-blood.mjs'];
  const result=spawnSync(program,[...prefix,'-C',dir,...args],{encoding:'utf8',input,timeout:30000});
  if(result.error)throw result.error;
  assert.equal(result.status,status,JSON.stringify({host,args,err:result.stderr,out:result.stdout}).slice(0,450));
  return status===2?result.stderr:JSON.parse(result.stdout);
}
function fixture(t){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','books-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(root,dir,{recursive:true});
  return dir;
}
const stored=files[type].replace('      book:\n','      filename: {type: string}\n      book:\n')
  .replace('collection:\n','collection:\n  path:\n    pattern: "Cards/{filename}.md"\n    fields: [filename]\n')
  .replace('title: book.name','title: filename');

test('CLI hosts use a filename field for link-preserving renames in both directions',t=>{
  const dir=fixture(t);
  writeFileSync(join(dir,type),stored);
  writeFileSync(join(dir,'Index.md'),'[[Cards/The Waves|The book]]\n');
  let prev=path;
  for(const [host,other,title] of [['standalone','wasm','The Years'],['wasm','standalone','The Waves']]){
    const name='Cards/'+title+'.md';
    const view=cli(host,dir,['get-contract',prev,ref,'--type','book']);
    assert.equal(view.fields.title,prev.slice(6,-3));
    const draft=cli(host,dir,['map-contract',prev,ref,'-'],{input:JSON.stringify({title})});
    assert.deepEqual(draft.patch,{filename:title});
    assert.deepEqual(draft.unset,[]);
    const args=['update-contract',prev,ref,JSON.stringify({title}),'--if-revision',view.revision,
      '--if-contract-digest',view.contract_digest,'--if-implementation-digest',view.implementation_digest];
    const preview=cli(host,dir,args);
    assert.equal(preview.changes[prev],null);
    assert.ok(existsSync(join(dir,prev)));
    assert.deepEqual(preview.applied,[]);
    const applied=cli(other,dir,[...args,'--apply']);
    assert.deepEqual(applied.changes,preview.changes);
    assert.equal(applied.applied.length,3);
    assert.equal(applied.results[0].contract_record.path,name);
    assert.equal(applied.results[0].contract_record.fields.title,title);
    assert.equal(existsSync(join(dir,prev)),false);
    assert.equal(readFileSync(join(dir,name),'utf8'),files[path]);
    assert.equal(readFileSync(join(dir,'Index.md'),'utf8'),'[[Cards/'+title+'|The book]]\n');
    const fail=cli(other,dir,['update-contract',name,ref,'{}','--unset','["title"]','--apply'],{status:1});
    assert.equal(fail.error.reason,'path_value_missing');
    assert.ok(!existsSync(join(dir,'.mdbase-blood-txn')));
    prev=name;
  }
  const result=cli('standalone',dir,['create-contract','-',ref,'{"title":"Orlando"}','--body','Next.','--apply']);
  assert.equal(result.results[0].path,'Cards/Orlando.md');
  assert.equal(result.results[0].body,'Next.');
  assert.ok(!Object.hasOwn(result.results[0].frontmatter,'filename'));
  assert.equal(cli('wasm',dir,['get-contract','Cards/Orlando.md',ref]).fields.title,'Orlando');
});

test('both CLI hosts promote an untyped note only when requested and accept exact contract versions',t=>{
  const dir=fixture(t);
  for(const host of ['standalone','wasm']){
    const plain=host+'.md';
    writeFileSync(join(dir,plain),'Body.\n');
    const catalog=cli(host,dir,['contracts',selection.contract]);
    assert.equal(catalog.implementations[0].type,'book');
    const input='{"title":"Orlando"}';
    assert.deepEqual(cli(host,dir,['map-contract','-',ref,input]).patch,{book:{name:'Orlando'}});
    const args=['update-contract',plain,ref,input];
    const missing=cli(host,dir,[...args,'--apply'],{status:1});
    assert.equal(missing.error.reason,'data_contract_not_implemented');
    assert.equal(readFileSync(join(dir,plain),'utf8'),'Body.\n');
    const promoted=cli(host,dir,[...args,'--promote','--apply']);
    assert.equal(promoted.results[0].body,'Body.\n');
    assert.equal(cli(host,dir,['get-contract',plain,ref]).fields.title,'Orlando');
    cli(host,dir,['get-contract',plain,'demo.reading@^1.0.0'],{status:2});
    cli(host,dir,['get-contract',plain,ref,'--apply'],{status:2});
    cli(host,dir,['update-contract',plain,ref,'[]'],{status:2});
    cli(host,dir,['update-contract',plain,ref,'{}','--unset','bad'],{status:2});
  }
});

test('a lifecycle rule cannot silently invalidate the final view',async t=>{
  const source=files[type].replace('implements:\n',
    "lifecycle:\n  on_update:\n    set:\n      book.name: {literal: ''}\nimplements:\n");
  const db=await openSession({...files,[type]:source});
  t.after(()=>db.close());
  const mapping=await db.mapContractWrite(selection,{title:'Valid input'},{path});
  assert.equal(mapping.patch.book.name,'Valid input');
  const before=db.version;
  await assert.rejects(db.updateContractRecord(path,selection,{title:'Valid input'}),/data_contract_record_invalid/);
  assert.equal(db.version,before);
  assert.equal((await db.read(path)).document,files[path]);
});
