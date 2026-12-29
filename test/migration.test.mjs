import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,cpSync,statSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {loadEngine,openDirectory,migrationPlan,nextFiles} from '../lib/node.mjs';

const hash=doc=>'sha256:'+createHash('sha256').update(doc).digest('hex');
const root='examples/legacy',config='mdbase.yaml',book='Definitions/book.md';
const draft='Reading/The Waves.mdx',author='Authors/Virginia Woolf.md';
const read=p=>readFileSync(p,'utf8');
const wasm=await loadEngine();
const legacy={...openDirectory(wasm,root).files};
const clone=files=>Object.fromEntries(Object.entries(files).reverse());
const fixture=t=>{
  const folder=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','legacy-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const dir=join(folder,'library');
  cpSync(root,dir,{recursive:true});
  return {dir,file:join(folder,'approval.json')};
};

for (const backend of ['wasm','native']){
  test(backend+' migration retains all notes, preserves body bytes, verifies every source hash and supports undo',async()=>{
    const engine=await loadEngine(backend);
    const source={...legacy,[book]:'\uFEFF'+legacy[book].replaceAll('\n','\r\n')+'**Résumé**.\r\n😀',
      'Drafts/bad.md':'---\ntype: book\n---\n',
      'Reading/future.private.md':'---\ntype: author\n---\n',
      'Child/mdbase.yaml':'spec_version: 0.2.1\n','Child/private.mdx':'---\ntype: book\n---\n'};
    const review=migrationPlan(engine,source);
    assert.equal(review.valid,true,JSON.stringify(review.error??review.report.diagnostics));
    assert.deepEqual(review,migrationPlan(engine,clone(source)));
    assert.deepEqual(review.changes,{});
    assert.deepEqual(review.report.incompatible_records,[]);
    assert.equal(review.report.records_checked,2);
    assert.equal(review.report.types.length,2);
    assert.equal(review.report.types[1].source_revision,hash(source[book]));
    assert.match(review.diff,/^--- a\/mdbase\.yaml\n\+\+\+ b\/mdbase\.yaml\n@@ /);
    assert.ok(review.diff.includes('+++ b/'+book));
    const plan=migrationPlan(engine,source,{mode:'apply',review});
    const {backup_path:path,backup_revision:revision}=review.confirmation;
    assert.equal(plan.expected_revision,review.confirmation.target_revision);
    assert.equal(Object.keys(plan.changes).length,4);
    assert.ok(plan.changes[book].startsWith('\uFEFF---\r\n'));
    assert.ok(plan.changes[book].endsWith(source[book].split('---\r\n').at(-1)));
    assert.ok(plan.changes[book].includes('x-library'));
    assert.ok(plan.changes[config].includes('.library-cache'));
    const json=plan.changes[path],backup=JSON.parse(json);
    assert.equal(hash(json),revision);
    assert.equal(backup.files.length,3);
    for (const file of backup.files){
      assert.equal(file.original,source[file.path]);
      assert.equal(file.before,hash(source[file.path]));
      assert.equal(file.after,hash(plan.changes[file.path]));
    }
    const migrated=nextFiles(source,plan);
    for(const key of Object.keys(source))if(!Object.hasOwn(plan.changes,key))assert.equal(migrated[key],source[key]);
    const twice=migrationPlan(engine,migrated,{mode:'apply',review});
    assert.equal(twice.error.code,'already_migrated');
    assert.deepEqual(twice.changes,{});
    migrated[author]+='\nAn edit after the upgrade.\n';
    const restore=migrationPlan(engine,migrated,{mode:'restore',review});
    assert.equal(restore.valid,true);
    const restored=nextFiles(migrated,restore);
    assert.deepEqual({...restored},{...source,[author]:migrated[author],[path]:json});
    const reapply=migrationPlan(engine,restored);
    assert.ok(reapply.valid);
    assert.equal(reapply.report.reuse_backup,true);
    assert.equal(reapply.confirmation.backup_revision,revision);
    assert.equal(migrationPlan(engine,restored,{mode:'apply',review:reapply}).changes[path],undefined);
  });
  test(backend+' lost approvals, hidden bad records, changed backups and drifted definitions fail closed',async()=>{
    const engine=await loadEngine(backend);
    const review=migrationPlan(engine,legacy);
    const upgrade=files=>migrationPlan(engine,files,{mode:'apply',review});
    const restore=files=>migrationPlan(engine,files,{mode:'restore',review});
    assert.throws(()=>migrationPlan(engine,legacy,{mode:'apply'}),/valid migration/);
    for(const bad of [
      {...legacy,[book]:legacy[book]+'\nNew details\n'},
      {...legacy,[draft]:legacy[draft]+'\nAn edit\n'},
      {...legacy,'new.md':'new file'}
    ]){
      const changed=upgrade(bad);
      assert.equal(changed.error.code,'concurrent_modification');
      assert.deepEqual(changed.changes,{});
    }
    const invalid=migrationPlan(engine,{...legacy,[draft]:'---\ntype: book\n---\n'});
    assert.equal(invalid.error.code,'migration_blocked');
    assert.equal(invalid.report.incompatible_records[0].path,draft);
    assert.deepEqual(invalid.changes,{});
    const unsupported=migrationPlan(engine,{...legacy,[book]:legacy[book].replace('generated: uuid','generated: sequence')});
    assert.equal(unsupported.valid,false);
    assert.equal(unsupported.report.unsupported[0].path,book);
    assert.equal(unsupported.confirmation,undefined);
    assert.throws(()=>upgradeWithReview(unsupported),/valid migration/);
    function upgradeWithReview(candidate){return migrationPlan(engine,legacy,{mode:'apply',review:candidate});}
    const applied=nextFiles(legacy,upgrade(legacy));
    const path=review.confirmation.backup_path;
    const copy=JSON.parse(applied[path]);
    copy.files[0].original='malformed';
    assert.equal(restore({...applied,[path]:JSON.stringify(copy)}).error.code,'invalid_migration_backup');
    assert.equal(restore({...applied,[book]:applied[book]+'local'}).error.code,'concurrent_modification');
    assert.equal(restore({...applied,[config]:applied[config]+'\n# edit\n'}).error.code,'concurrent_modification');
    const collision=migrationPlan(engine,{...legacy,[path]:'occupied'});
    assert.equal(collision.error.code,'migration_backup_conflict');
    assert.equal(restore({...applied,[path]:'{}'}).valid,false);
    assert.deepEqual(restore({...applied,[path]:'{}'}).changes,{});
    const tampered=structuredClone(review);
    tampered.confirmation.backup_path=draft;
    assert.equal(upgradeWithReview(tampered).valid,false);
    for(const source of [
      {...legacy,[config]:'spec_version: "1.0.0"'},
      {...legacy,[config]:'spec_version: 0.2.0\nsettings: {extensions: md}\n'},
      {...legacy,[book]:'---\nx: [\n---\n'},
      {...legacy,'Definitions/BOOK.md':legacy[book]},
      {...legacy,'Definitions/manual.md':'Doc only'},
    ])assert.equal(migrationPlan(engine,source).valid,false);
  });
}

const routes={
  native:['build/mdbase'],
  wasm:[process.execPath,'bin/mdbase-blood.mjs'],
  nodeNative:[process.execPath,'bin/mdbase-blood.mjs','--native']
};
function cli(route,dir,args,expected=0,input) {
  const [cmd,...prefix]=routes[route];
  const {status,stdout,stderr,error}=spawnSync(cmd,[...prefix,'-C',dir,...args],{input,encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024});
  if(error)throw error;
  assert.equal(status,expected,JSON.stringify({route,args,stderr,stdout}).slice(0,690));
  return expected===2?stderr:args.includes('--diff')?stdout:JSON.parse(stdout);
}
for(const [reader,writer] of [['native','wasm'],['wasm','native'],['nodeNative','wasm']]){
  test(reader+' approves and restores a '+writer+' migration with custom extension discovery',t=>{
    const {dir,file}=fixture(t);
    mkdirSync(join(dir,'Child'));
    writeFileSync(join(dir,'Child/mdbase.yaml'),'invalid yaml: {');
    writeFileSync(join(dir,'Child/unreadable.md'),Buffer.of(255));
    const review=cli(reader,dir,['migrate']);
    assert.equal(review.valid,true);
    assert.equal(review.report.records_checked,2);
    assert.deepEqual(cli(writer,dir,['migrate']),review);
    assert.equal(cli(writer,dir,['migrate','--diff']),review.diff);
    writeFileSync(file,JSON.stringify({...review,changes:{'rogue.md':'ignored'}}));
    const request=['migrate','--review',file];
    const preview=cli(writer,dir,request);
    assert.equal(preview.valid,true);
    assert.deepEqual(preview.applied,[]);
    assert.equal(preview.changes['rogue.md'],undefined);
    assert.equal(read(join(dir,config)),legacy[config]);
    writeFileSync(join(dir,draft),legacy[draft]+'# Extra\n');
    assert.equal(cli(writer,dir,[...request,'--apply'],1).error.code,'concurrent_modification');
    assert.ok(!existsSync(join(dir,review.confirmation.backup_path)));
    writeFileSync(join(dir,draft),legacy[draft]);
    const applied=cli(writer,dir,[...request,'--apply']);
    assert.deepEqual(applied.changes,preview.changes);
    assert.equal(applied.report.post_apply_validation,'passed');
    const backup=review.confirmation.backup_path;
    assert.equal(applied.applied[0],backup);
    assert.equal(statSync(join(dir,backup)).mode&0o777,0o600);
    assert.equal(hash(read(join(dir,backup))),review.confirmation.backup_revision);
    assert.equal(cli(reader,dir,['validate']).valid,true);
    const row=cli(reader,dir,['read',draft]);
    assert.equal(row.effective_frontmatter.status,'unread');
    assert.equal(row.frontmatter.status,undefined);
    assert.equal(row.document,legacy[draft]);
    assert.equal(cli(reader,dir,[...request,'--apply'],1).error.code,'already_migrated');
    const rollback=['restore-migration','--review',file];
    const change=read(join(dir,book));
    writeFileSync(join(dir,book),change+'# New metadata\n');
    assert.equal(cli(reader,dir,[...rollback,'--apply'],1).error.code,'concurrent_modification');
    writeFileSync(join(dir,book),change);
    assert.deepEqual(cli(reader,dir,rollback).applied,[]);
    const restored=cli(reader,dir,[...rollback,'--apply']);
    assert.equal(restored.report.post_apply_validation,'restored');
    assert.equal(restored.applied.length,3);
    for(const [key,bytes] of Object.entries(legacy))assert.equal(read(join(dir,key)),bytes);
    assert.equal(hash(read(join(dir,backup))),review.confirmation.backup_revision);
    assert.equal(cli(writer,dir,['migrate']).report.reuse_backup,true);
    cli(reader,dir,['migrate','--apply'],2);
    cli(writer,dir,['restore-migration','--apply'],2);
    cli(reader,dir,['migrate','--review','-'],2,'{"valid":true,"valid":false}');
    cli(reader,dir,['migrate','--diff','--apply','--review',file],2);
    assert.equal(existsSync(join(dir,'.mdbase-blood-txn')),false);
  });
}

test('the directory host keeps a private verified plan and rolls back if the verifier rejects',t=>{
  const {dir}=fixture(t);
  const review=openDirectory(wasm,dir).migration();
  assert.throws(review.apply,/approved/);
  const request={mode:'apply',review};
  let calls=0;
  const rejected=Object.assign(op=>{
    if(op.op==='migration'&&op.mode==='verify'){calls++;return {valid:false};}
    return wasm(op);
  },{batch:wasm.batch});
  const tx=openDirectory(rejected,dir).migration(request);
  assert.throws(tx.apply,/verification failed/);
  assert.equal(calls,1);
  assert.equal(existsSync(join(dir,'.mdbase-blood-txn')),false);
  assert.deepEqual({...openDirectory(wasm,dir).files},legacy);
  const approved=openDirectory(wasm,dir).migration(request);
  const {backup_path:path,backup_revision:revision}=approved.confirmation;
  approved.confirmation.backup_path=author;
  approved.changes[book]='other';
  approved.changes[author]='do not save';
  approved.expected_revision=hash('fake');
  const applied=approved.apply();
  assert.equal(applied[0],path);
  assert.equal(hash(read(join(dir,path))),revision);
  assert.equal(read(join(dir,author)),legacy[author]);
  assert.ok(read(join(dir,book)).includes('mdbase.type'));
  assert.throws(approved.apply,/Already applied/);
});

test('unsafe legacy settings, nested semantics and ill-typed migration controls are never silently dropped',()=>{
  for(const extra of [
    'exclude: ["[z-a]"]','record_extensions: [mdx]','extensions: ["."]','extensions: ["../../md"]',
    'default_validation: 3','default_validation: warn, validation: error','default_strict: 1','id_field: 123'
  ]){
    const reply=migrationPlan(wasm,{[config]:'spec_version: 0.2.0\nsettings: {'+extra+'}\n'});
    assert.equal(reply.valid,false,extra);
    assert.deepEqual(reply.changes,{});
  }
  const base={[config]:'spec_version: 0.2.1\nsettings: {default_strict: warn}\n'};
  const type=(declaration,head='')=>({...base,'_types/task.md':'---\nname: task\n'+head+'fields:\n  a: '+declaration+'\n---\n'});
  const warn=migrationPlan(wasm,type('string'));
  assert.equal(warn.valid,true);
  assert.equal(warn.report.warnings[0].code,'strict_warn_relaxed');
  for(const field of [
    'false','{type: list, unique: "true"}','{type: string, required: yes}','{type: integer, min: 1.2}',
    '{type: object, fields: {b: {type: string, generated: uuid}}}','{type: enum, values: [a, 2]}',
    '{type: string, generated: {sequence: {start: 5}}}','{type: string, generated: {from: name, transform: reverse}}',
    '{type: datetime, generated: {type: now, format: local}}','{type: link, target: task, target_type: book}',
    '{type: list, items: {type: string, computed: x}}','{type: list, items: {type: string, required: true}}'
  ]){
    const rejected=migrationPlan(wasm,type(field));
    assert.equal(rejected.valid,false,field);
    assert.deepEqual(rejected.changes,{});
    assert.equal(rejected.confirmation,undefined);
  }
  const missing=migrationPlan(wasm,type('integer','extends: missing\n'));
  assert.equal(missing.error.code,'missing_parent_type');
  assert.equal(missing.error.parent,'missing');
  const cycle=migrationPlan(wasm,type('integer','extends: Task\n'));
  assert.equal(cycle.error.code,'circular_inheritance');
  const old=type('{type: list, items: {type: link}}');
  old['a.md']='---\ntype: task\na: ["[[b]]"]\n---\n';
  old['b.md']='---\ntype: task\n---\n';
  assert.equal(migrationPlan(wasm,old).valid,true);
  const explicit={...old,'_types/task.md':old['_types/task.md'].replace('type: link','type: link, target: any')};
  assert.equal(migrationPlan(wasm,explicit).report.incompatible_records[0].issues[0].code,'link_target_type_mismatch');
});

test('legacy config with BOM discovers non-Markdown extensions on both hosts and restores its exact bytes',t=>{
  const {dir,file}=fixture(t);
  const raw='\uFEFF'+legacy[config].replaceAll('\n','\r\n');
  writeFileSync(join(dir,config),raw);
  const review=cli('native',dir,['migrate']);
  assert.equal(review.report.records_checked,2);
  assert.deepEqual(cli('wasm',dir,['migrate']),review);
  assert.equal(review.report.warnings[0].code,'config_bom_removed');
  writeFileSync(file,JSON.stringify(review));
  const applied=cli('native',dir,['migrate','--review',file,'--apply']);
  assert.equal(applied.valid,true);
  assert.equal(read(join(dir,config)).charAt(0),'s');
  assert.equal(read(join(dir,config)).includes('\r\n'),true);
  const restored=cli('wasm',dir,['restore-migration','--review',file,'--apply']);
  assert.equal(restored.valid,true);
  assert.equal(read(join(dir,config)),raw);
});

for (const [reader,writer] of [['wasm','native'],['native','wasm']]){
  test(reader+' approval pins the replacement generator across a '+writer+' upgrade',t=>{
    const {dir,file}=fixture(t);
    const source=legacy[book].replace('generated: uuid','generated: {random: 8}');
    writeFileSync(join(dir,book),source);
    const without=cli(reader,dir,['migrate'],1);
    assert.equal(without.report.unsupported[0].field,'id');
    const review=cli(reader,dir,['migrate','--replace-random','ulid']);
    assert.equal(review.valid,true);
    assert.equal(review.report.warnings.some(w=>w.code==='random_generator_replaced'&&w.replacement==='ulid'),true);
    writeFileSync(file,JSON.stringify(review));
    const cmd=['migrate','--review',file,'--apply','--replace-random'];
    const changed=cli(writer,dir,[...cmd,'uuid'],1);
    assert.equal(changed.error.code,'concurrent_modification');
    assert.equal(read(join(dir,book)),source);
    assert.equal(cli(writer,dir,[...cmd,'ulid']).report.post_apply_validation,'passed');
    assert.equal(read(join(dir,draft)),legacy[draft]);
    const rollback=['restore-migration','--review',file,'--apply'];
    cli(reader,dir,[...rollback,'--replace-random','ulid'],2);
    assert.equal(cli(reader,dir,rollback).valid,true);
    assert.equal(read(join(dir,book)),source);
    cli(reader,dir,['migrate','--replace-random','random'],2);
  });
}
