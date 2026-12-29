import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,loadEngine,openDirectory,openSession} from '../lib/node.mjs';

const sample='examples/setup',manifest=join(sample,'reading.json'),starters=join(sample,'starters.json');
const text=path=>readFileSync(path,'utf8');
const app=JSON.parse(text(manifest)),records=JSON.parse(text(starters));
const view='Library.base',files={[view]:text(join(sample,view))};
const book='_types/book.md',contract='_contracts/obsidian.base/1.0.0.md';
const reviewOptions={records,seed:'ab'.repeat(32),clock:'2026-02-01T12:23:12Z',timezone:'UTC'};
const digest=source=>'sha256:'+createHash('sha256').update(source).digest('hex');
const scratch=t=>{
  const folder=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','setup-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const dir=join(folder,'notes');
  mkdirSync(dir);
  writeFileSync(join(dir,view),files[view]);
  return {folder,dir};
};
const routes={
  standalone:['build/mdbase'],
  wasm:[process.execPath,'bin/mdbase-blood.mjs'],
  nodeNative:[process.execPath,'bin/mdbase-blood.mjs','--native']
};
function cli(route,dir,args,expected=0,input) {
  const [cmd,...prefix]=routes[route];
  const {status,stdout,stderr,error}=spawnSync(cmd,[...prefix,'-C',dir,...args],{input,encoding:'utf8',timeout:30000});
  if(error)throw error;
  assert.equal(status,expected,JSON.stringify({route,args,stderr,stdout}).slice(0,560));
  return expected===2?stderr:JSON.parse(stdout);
}

for(const backend of ['native','wasm']){
  test(backend+' installation stages one complete catalog, starter notes and a working Base',async t=>{
    const cold=new Collection(await loadEngine(backend),files);
    const db=await openSession(files,{backend});
    t.after(()=>db.close());
    const definition=cold.assessDefinitions(app);
    assert.equal(definition.scope,'resources');
    assert.equal(definition.resource_changes[book],app.provisions.type_packs[0].resources[0].document);
    assert.deepEqual(definition,await db.assessDefinitions(app));
    assert.throws(()=>cold.applySetup(app,definition),/full setup review/);
    const r=cold.assessSetup(app,reviewOptions);
    assert.deepEqual(r,await db.assessSetup(app,reviewOptions));
    assert.equal(r.scope,'collection');
    assert.equal(r.status,'setup');
    assert.equal(r.confirmation.seed,reviewOptions.seed);
    assert.equal(r.confirmation.clock,reviewOptions.clock);
    assert.deepEqual(r.files.map(row=>[row.path,row.action]),[[view,'promote']]);
    assert.deepEqual(r.records,records.map(({path})=>({path,action:'create'})));
    const before=db.version;
    const dry={records,dry_run:true};
    assert.deepEqual(await db.applySetup(app,r,dry),cold.applySetup(app,r,dry));
    assert.deepEqual(await db.snapshot(),files);
    assert.equal(db.version,before);
    assert.deepEqual(cold.snapshot(),files);
    assert.deepEqual(await db.applySetup(app,r,{records}),cold.applySetup(app,r,{records}));
    assert.deepEqual(await db.snapshot(),cold.snapshot());
    const state=cold.snapshot();
    assert.strictEqual(state[view],files[view]);
    assert.equal(Object.keys(state).length,9);
    for(const {path,document} of records)assert.equal(state[path],document);
    const note=await db.read(records[1].path);
    assert.equal(note.effective_frontmatter.status,'unread');
    assert.equal(note.frontmatter.status,undefined);
    const table=await db.executeBase(view);
    assert.deepEqual(table.rows.map(r=>r.cells[0].value),['The Odyssey','The Waves']);
    assert.throws(()=>cold.applySetup(app,r,{records}),/concurrent_modification/);
    await assert.rejects(db.applySetup(app,r,{records}),/concurrent_modification/);
    const next=await db.assessSetup(app,reviewOptions);
    assert.ok(next.applicable);
    assert.equal(next.status,'current');
    assert.deepEqual(next.operations,[]);
    assert.deepEqual(next.records.map(r=>r.action),['skip','skip']);
    await db.applySetup(app,next,{records});
    assert.deepEqual(await db.snapshot(),state);
  });

  test(backend+' setup review binds the app, clock, seed, starters, content and approved adoptions',async()=>{
    const engine=await loadEngine(backend);
    const db=new Collection(engine,files);
    const review=db.assessSetup(app,reviewOptions);
    const altered=(name,value)=>({...review,confirmation:{...review.confirmation,[name]:value}});
    for(const [m,r,opts] of [
      [{...app,name:'Another room'},review,{records}],
      [app,review,{records:records.slice(1)}],
      [app,review,{records:[...records].reverse()}],
      [app,altered('clock','2026-05-01T01:02:03Z'),{records}],
      [app,altered('seed','cd'.repeat(32)),{records}],
      [app,altered('provision_digest',digest('other')),{records}],
      [app,altered('assessment_digest',digest('other')),{records}]
    ])assert.throws(()=>db.applySetup(m,r,opts),/concurrent_modification/);
    const changed=new Collection(engine,{...files,'new.md':'A concurrent edit.\n'});
    assert.throws(()=>changed.applySetup(app,review,{records}),/concurrent_modification/);
    const nested=new Collection(engine,{...files,'sub/mdbase.yaml':'','sub/user.md':'x'});
    assert.throws(()=>nested.applySetup(app,review,{records}),/concurrent_modification/);
    const excluded=new Collection(engine,{...files,'sub/mdbase.yaml':'','sub/user.md':'y'});
    assert.equal(nested.assessSetup(app).collection_revision,excluded.assessSetup(app).collection_revision);
    assert.deepEqual(db.snapshot(),files);
    const current=app.provisions.type_packs[0].resources[1].document;
    const mine=current+'A local contract description.\n';
    const local=new Collection(engine,{...files,[contract]:mine});
    const conflict=local.assessSetup(app);
    assert.equal(conflict.status,'conflict');
    assert.equal(conflict.applicable,false);
    assert.deepEqual(conflict.adoptable,{[contract]:digest(mine)});
    assert.throws(()=>local.applySetup(app,conflict),/collection_setup_conflict/);
    assert.throws(()=>local.assessSetup(app,{adopt:{[contract]:digest(current)}}),/concurrent_modification/);
    assert.throws(()=>local.assessSetup(app,{adopt:{[view]:digest(files[view])}}),/concurrent_modification/);
    const approved=local.assessSetup(app,{adopt:conflict.adoptable});
    assert.equal(approved.provision_digest,conflict.provision_digest);
    assert.notEqual(approved.assessment_digest,conflict.assessment_digest);
    local.applySetup(app,approved);
    assert.equal(local.snapshot()[contract],current);
  });

  test(backend+' occupied paths are skipped, a bad last entry aborts, deleted seeds can be restored',async()=>{
    const engine=await loadEngine(backend);
    const occupied={...files,[records[0].path]:'User content\n'};
    const db=new Collection(engine,occupied);
    const opts={...reviewOptions,records:[...records,{path:'Books/Broken.md',document:'---\nx: [\n---\n'}]};
    assert.throws(()=>db.assessSetup(app,opts),/collection_setup_conflict/);
    assert.deepEqual(db.snapshot(),occupied);
    const ready=db.assessSetup(app,reviewOptions);
    assert.deepEqual(ready.records.map(r=>r.action),['skip','create']);
    db.applySetup(app,ready,{records});
    const state=db.snapshot();
    assert.equal(state[records[0].path],'User content\n');
    // The user owns a removed seed. Only a lost contract provider is restored.
    delete state[book];
    const gone=new Collection(engine,state);
    assert.equal(gone.assessSetup(app).status,'current');
    const provider='_types/obsidian_base.md';
    const original=state[provider];
    delete state[provider];
    const missing=new Collection(engine,state);
    const repair=missing.assessSetup(app,reviewOptions);
    assert.equal(repair.status,'setup');
    missing.applySetup(app,repair,{records});
    assert.deepEqual(missing.snapshot(),{...state,[provider]:original});
  });

  test(backend+' prospective extensions participate in snapshot checks and never rewrite existing files',async t=>{
    const {dir}=scratch(t);
    const engine=await loadEngine(backend);
    const article=join(dir,'Index.rst');
    writeFileSync(article,'Contents\n========\n');
    mkdirSync(join(dir,'Nested'));
    writeFileSync(join(dir,'Nested/mdbase.yaml'),'');
    writeFileSync(join(dir,'Nested/Index.rst'),'Unrelated\n');
    const application=withExtension('rst');
    const request={op:'assess_collection_setup',application};
    const original=openDirectory(engine,dir);
    assert.equal(original.files['Index.rst'],undefined);
    const [review]=original.plan(request).results;
    assert.deepEqual(review.files.map(r=>r.path).sort(),['Index.rst',view]);
    const apply={...request,op:'apply_collection_setup',...review.confirmation};
    const tx=original.plan(apply);
    assert.equal(tx.valid,true);
    writeFileSync(article,'Changed after preview\n');
    assert.throws(()=>tx.apply(),/changed|conflict|stale/i);
    assert.equal(existsSync(join(dir,book)),false);
    assert.equal(existsSync(join(dir,'mdbase.yaml')),false);
    const reopened=openDirectory(engine,dir);
    assert.equal(reopened.plan(apply).results[0].error.code,'concurrent_modification');
    writeFileSync(join(dir,view),files[view]+'\n');
    assert.throws(()=>original.plan(request),/changed during setup/);
  });
}

function withExtension(value){
  const a=structuredClone(app);
  const id='additional',path='/settings/record_extensions';
  a.requirements.configuration.push({id,path,predicate:'contains',value});
  a.provisions.configuration.push({requirement:id,path,operation:'set_add',value});
  return a;
}

test('setup rejects ambiguity, unowned options and out-of-range starter payloads',async()=>{
  const db=new Collection(await loadEngine(),files);
  const pack=app.provisions.type_packs[0];
  for(const a of [
    {...app,manifest_version:2},{...app,requirements:null},
    {...app,provisions:{type_packs:[{provision:pack,options:{installed_by:'someone.else'}}]}},
    {...app,provisions:{type_packs:[pack,pack]}}, {...app,provisions:{unknown:1}},
    {...app,provisions:{type_packs:Array(17).fill(pack)}},withExtension('../bad')
  ])assert.throws(()=>db.assessSetup(a),/collection_setup|invalid_pack/);
  for(const extra of [
    {...records[1],id:'bad'}, {...records[1],overwrite:true},
    {...records[1],path:'../unsafe.md'},{...records[1],path:records[0].path.toUpperCase()},
    {...records[1],path:'_contracts/user.md'}, {...records[1],document:'x'.repeat(262145)}
  ])assert.throws(()=>db.assessSetup(app,{records:[records[0],extra]}),/collection_setup/);
  assert.throws(()=>db.assessSetup(app,{records:Array.from({length:33},(_,i)=>({path:i+'.md',document:'text'}))}),/collection_setup/);
  assert.deepEqual(db.snapshot(),files);
});

for(const [from,to] of [['standalone','wasm'],['wasm','standalone'],['nodeNative','wasm']]){
  test(from+' review → '+to+' commit and reopen with an unchanged table and new records',t=>{
    const {folder,dir}=scratch(t);
    const path=join(folder,'app.json'),approval=join(folder,'approval.json');
    writeFileSync(path,JSON.stringify(withExtension('rst')));
    writeFileSync(join(dir,'Chapter.rst'),'A passage\n');
    const options=['--records',starters];
    const r=cli(from,dir,['assess-setup',path,...options]);
    assert.equal(r.status,'setup');
    assert.deepEqual(r.files.map(x=>x.path).sort(),['Chapter.rst',view]);
    assert.match(r.confirmation.seed,/^[a-f0-9]{64}$/);
    const requested=['apply-setup',path,'--review',approval,...options];
    // Only confirmation fields may influence the staged operation.
    writeFileSync(approval,JSON.stringify({...r,changes:{'user.md':'do not write'},operations:[]}));
    const dry=cli(to,dir,requested);
    assert.equal(dry.valid,true);
    assert.deepEqual(dry.applied,[]);
    assert.equal(dry.changes['user.md'],undefined);
    assert.equal(dry.changes[view],undefined);
    assert.equal(dry.changes['Chapter.rst'],undefined);
    assert.equal(Object.keys(dry.changes).length,8);
    assert.deepEqual(readdirSync(dir).sort(),['Chapter.rst',view]);
    writeFileSync(join(dir,'Chapter.rst'),'Edited while reviewing\n');
    const stale=cli(to,dir,[...requested,'--apply'],1);
    assert.equal(stale.error.code,'concurrent_modification');
    assert.deepEqual(readdirSync(dir).sort(),['Chapter.rst',view]);
    writeFileSync(join(dir,'Chapter.rst'),'A passage\n');
    const actual=cli(to,dir,[...requested,'--apply']);
    assert.deepEqual(actual.applied.sort(),Object.keys(dry.changes).sort());
    for(const [name,source] of Object.entries(dry.changes))assert.equal(text(join(dir,name)),source);
    assert.equal(text(join(dir,view)),files[view]);
    assert.equal(text(join(dir,'Chapter.rst')),'A passage\n');
    const table=cli(from,dir,['base',view,'0']);
    assert.deepEqual(table.rows.map(r=>r.path),records.map(r=>r.path).reverse());
    const now=cli(to,dir,['assess-setup',path,...options]);
    assert.equal(now.status,'current');
    writeFileSync(approval,JSON.stringify(now));
    const noops=cli(from,dir,[...requested,'--apply']);
    assert.deepEqual(noops.applied,[]);
    assert.deepEqual(noops.changes,{});
  });
}

for(const host of Object.keys(routes)){
  test(host+' CLI rejects misleading review files, duplicate JSON keys and missing guards',t=>{
    const {dir,folder}=scratch(t);
    const r=cli(host,dir,['assess-definitions',manifest]);
    assert.equal(r.scope,'resources');
    const path=join(folder,'definition.json');
    writeFileSync(path,JSON.stringify(r));
    cli(host,dir,['apply-setup',manifest,'--review',path,'--apply'],2);
    cli(host,dir,['apply-setup',manifest,'--apply'],2);
    cli(host,dir,['assess-setup','-'],2,'{"id":"one","id":"two"}');
    cli(host,dir,['assess-setup','-','--records','-'],2,'');
    assert.deepEqual(readdirSync(dir),[view]);
  });
}
