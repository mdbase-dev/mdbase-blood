// The vendored TaskNotes provision in tasknotes-app at 2923993b and Connect's
// rc23 fixture contain identical data. Use only the pinned Connect fixtures.
import {nativeEngine,wasmEngine,nextFiles,plan,decodeTypePack,loadTypePack} from '../lib/node.mjs';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary), wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const fixture=name=>readFileSync('.reference/runtime/crates/core/tests/tasknotes_upgrade/'+name,'utf8');
const hash=s=>createHash('sha256').update(s).digest('hex');
const revision=s=>'sha256:'+hash(s);
const config={'mdbase.yaml':'spec_version: "0.3.0"\n'};
const pluginConfig=fixture('mdbase.yaml'),plugin=fixture('task.md'),legacy=fixture('legacy-rc3.md');
const task='_types/task.md',schema='_schemas/tasknotes/tasknotes-task.schema.json';
const backup=(path,s)=>'_types/setup-backups/'+hash(s)+'/'+path.split('/').at(-1)+'.bak';
function pack(provision) {
  const pack='mdbase-pack.yaml';
  return {op:'assess_type_pack',pack,installed_by:'dev.tasknotes.app',assets:{
    [pack]:JSON.stringify(provision.manifest),
    ...Object.fromEntries(provision.resources.map(r=>[r.source,r.document]))
  }};
}
const provision=JSON.parse(fixture('rc23.json'));
const old=pack(JSON.parse(fixture('rc20.json'))), next=pack(provision);
for(const backend of [native,wasm]) {
  const bundle=loadTypePack(backend,'.reference/runtime/crates/core/tests/tasknotes_upgrade/rc23.json');
  assert.deepEqual(bundle,decodeTypePack(backend,provision));
  assert.deepEqual(JSON.parse(bundle.assets[bundle.pack]),provision.manifest);
  for(const r of provision.resources)assert.equal(bundle.assets[r.source],r.document);
}
const apply=(op,d)=>({...op,op:'apply_type_pack',assessment_digest:d});
const cases=[];
function test(label,files,op=next){
  const resources=Object.fromEntries(Object.entries(files).filter(([k])=>k.endsWith('.json')));
  cases.push({label,files,resources,operations:[op]});
}
function installed(files,op) {
  const a=plan(native,files,op).results[0];
  assert.ok(a.applicable);
  return nextFiles(files,plan(native,files,apply(op,a.assessment_digest)));
}
const stock=installed(config,old), current=installed(config,next);
const notes=Object.fromEntries(Array.from({length:36},(_,i)=>['Tasks/Rehearsal '+i+'.md',
  "---\ntags: [task]\nstatus: legacy-"+(i%12)+"\npriority: legacy-high\ndate_due: '"+(i<6?'2025-10-06T22:32':'2025-10-07')+"'\n---\n"]));
const pluginFiles={...notes,'mdbase.yaml':pluginConfig,[task]:plugin};
for(const [path,doc] of Object.entries(stock)){
  if(path.startsWith('_schemas/tasknotes/')||path==='_contracts/tasknotes.task/0.3.0-rc.6.md') pluginFiles[path]=doc;
}
test('install old',config,old);
test('install current',config);
test('stock',stock);
const customized={'mdbase.yaml':config['mdbase.yaml']+'settings: {types_folder: Meta/Types, contracts_folder: Meta/Contracts}\n'};
const customInstall=installed(customized,old);
test('configured install',customized);
test('configured upgrade',customInstall);
test('configured repeat',installed(customized,next));
test('earlier redirect',installed(config,{...old,target_overrides:{[task]:'_types/Inbox.md'}}));
test('repeat',current);
test('plugin',pluginFiles);
test('previously adopted',{...stock,...pluginFiles});
test('backup exists',{...pluginFiles,[backup(task,plugin)]:plugin});
test('backup collision',{...pluginFiles,[backup(task,plugin)]:'edited original\n'});
test('schema collision',{...stock,[backup(schema,stock[schema])]:'occupied\n'});
test('diverged schema',{...pluginFiles,[schema]:'{"type":"number"}'});
test('restored backup',{...pluginFiles,[backup(schema,stock[schema])]:stock[schema]});
const renamed=plugin.replaceAll('legacy-11','my-custom-status').replaceAll('date_due','my_deadline');
const variants={
  alias:renamed, edit:plugin+'personal edits\n', legacy, body:stock[task]+'local body\n',
  rename:plugin.replace('name: task\n','name: custom_task\n'),
  'newer partial':plugin.replace('0.3.0-rc.6','0.3.0-rc.7'),
  'caret version':plugin.replace('0.3.0-rc.6','^0.3.0-rc.6'),
  'exact version':plugin.replace('0.3.0-rc.6','=0.3.0-rc.6'),
  'range version':plugin.replace('0.3.0-rc.6','">=0.3.0-rc.6 <0.3.0-rc.7"'),
  'user timezone':plugin.replace('date_due:','date_due:\n          description: custom'),
  crlf:plugin.replaceAll('\n','\r\n'),
};
const baselines=provision.manifest.resources.find(r=>r.target===task).upgrade_from;
for(const row of baselines) {
  test('starter '+row.version,{...stock,[task]:row.document});
  variants['custom v'+row.version]=row.document.replace('          - cancelled\n','          - cancelled\n          - waiting\n')+'Local text\n';
}
for(const [label,doc] of Object.entries(variants)) {
  const files={...stock,...pluginFiles,[task]:doc};
  test(label,files);
  test('review '+label,files,{...next,adopt:{[task]:revision(doc)}});
  test('stale review '+label,files,{...next,adopt:{[task]:revision('old')}});
  test('preserve '+label,files,{...next,preserve_seed_targets:[task]});
}

const counts={assess:0,apply:0,changed:0,blocked:0,backups:0};
const differences=[];
function compare(label,key,actual,expected) {
  if(!isDeepStrictEqual(actual,expected))differences.push({label,key,actual,expected});
}
async function run(rows,applying){
  const reqs=rows.map(({label,...r})=>({op:'collection',...r}));
  const rust=rustBatch(reqs);
  const results=native.batch(reqs);
  const browser=await wasm.batch(reqs);
  const follow=[];
  for(const [i,row] of rows.entries()) {
    const {label,files,operations:[op]}=row;
    const {results:[a],changes}=results[i],r=rust[i].results[0];
    compare(label,'native vs wasm',browser[i],results[i]);
    compare(label,'valid',a.valid,r.valid);
    if (applying) counts.apply++;
    else counts.assess++;
    if(!a.valid || !r.valid) {
      counts.blocked++;
      compare(label,'error',a.error?.code,r.error?.code);
      compare(label,'intact',changes,{});
      continue;
    }
    if (!applying)follow.push({...row,label:'apply '+label,operations:[apply(op,r.assessment_digest)]});
    for (const key of ['target_overrides','status','applicable','pack','assessment_digest','lock_action','lock_digest'])
      compare(label,key,a[key],r[key]);
    for (const [j,x] of a.resources.entries()){
      const {message,...fields}=x;
      compare(label,x.target,fields,r.resources[j]);
    }
    compare(label,'issues',a.issues.map(i=>i.code).sort(),r.issues.sort());
    if (!applying) continue;
    if (Object.keys(changes).length) counts.changed++;
    for(const path of new Set([...Object.keys(changes),...Object.keys(r.changes)])) {
      compare(label,'bytes '+path,changes[path],r.changes[path]);
      if (path.endsWith('.bak')) counts.backups++;
      if (path.startsWith('Tasks/')) throw Error('pack touched '+path);
    }
    for(const [path,bak] of Object.entries(a.backups??{})) {
      const folder=files['mdbase.yaml']===customized['mdbase.yaml']?'Meta/Types':'_types';
      assert.equal(backup(path,files[path]).replace(/^_types/,folder),bak);
      assert.equal(changes[bak],files[path]);
    }
  }
  if(follow.length) await run(follow,true);
}
for(let i=0;i<cases.length;i+=5) await run(cases.slice(i,i+5),false);
console.log('TaskNotes type pack vs Rust',JSON.stringify(counts),'differences',differences.length);
if(differences.length) {
  writeFileSync('build/tasknotes-differences.json',JSON.stringify(differences,null,2));
  for(const {label,key,actual,expected} of differences.slice(0,10)) {
    console.error(label,key,JSON.stringify(actual)?.slice(0,55),JSON.stringify(expected)?.slice(0,55));
  }
  process.exitCode=1;
}

// Read the same provision as the published client through each independent
// filesystem bridge. Use valid dates to verify the local field map still
// serves contract reads after the upgrade.
import {mkdirSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';

function exerciseDirectory(first,second) {
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','tasknotes-'));
  const pack='.reference/runtime/crates/core/tests/tasknotes_upgrade/rc23.json';
  const opts=['--installed-by','dev.tasknotes.app'];
  const files={...pluginFiles};
  for(const [path,doc] of Object.entries(notes)) {
    files[path]=doc.replace('tags: [task]',"tags: [task]\ndate_created: '2025-10-04T08:00:00Z'")+"My notes.\n";
  }
  function cli(host,...args) {
    const [program,...rest]=host==='standalone'?[binary]:[process.execPath,'bin/mdbase-blood.mjs'];
    const {stdout,stderr,status}=spawnSync(program,[...rest,'-C',root,...args],{
      encoding:'utf8',timeout:30000,maxBuffer:8388608
    });
    assert.equal(status,0,[program,...args,stderr,stdout.slice(0,240)].join(' '));
    return JSON.parse(stdout);
  }
  const text=path=>readFileSync(join(root,path),'utf8');
  try {
    for(const [path,doc] of Object.entries(files)) {
      mkdirSync(dirname(join(root,path)),{recursive:true});
      writeFileSync(join(root,path),doc);
    }
    const review=cli(first,'assess-pack',pack,...opts);
    assert.ok(review.applicable && review.staged_catalog.valid);
    const args=['apply-pack',pack,...opts,'--assessment-digest',review.assessment_digest];
    assert.deepEqual(cli(second,...args).applied,[]);
    assert.equal(existsSync(join(root,'mdbase.lock.yaml')),false);
    const result=cli(second,...args,'--apply');
    assert.equal(result.applied.length,18);
    assert.equal(Object.keys(result.results[0].backups).length,3);
    for(const [key,to] of Object.entries(result.results[0].backups))assert.equal(text(to),files[key]);
    for(const path of Object.keys(notes))assert.equal(text(path),files[path]);
    const audit=cli(first,'validate');
    assert.equal(audit.records,36);
    assert.deepEqual(audit.types,['task','tasknotes-settings']);
    assert.equal(audit.diagnostics.filter(d=>d.severity==='error').length,0);
    for(const i of [0,17,35]){
      const op={op:'get_contract_view',contract:'tasknotes.task',version:'0.3.0-rc.7',path:'Tasks/Rehearsal '+i+'.md'};
      const {view}=cli(first,'run',JSON.stringify(op));
      assert.equal(view.due,i<6?'2025-10-06T22:32':'2025-10-07');
      assert.equal(view.status,'legacy-'+(i%12));
      assert.equal(view.dateCreated,'2025-10-04T08:00:00Z');
    }
    const recheck=cli(first,'assess-pack',pack,...opts);
    assert.equal(recheck.status,'current');
    assert.equal(recheck.lock_action,'unchanged');
    assert.equal(recheck.resources.length,15);
    assert.equal(recheck.resources.filter(r=>r.action==='unchanged').length,13);
    assert.deepEqual(recheck.resources.filter(r=>r.action==='preserve').map(r=>r.target),[task,'_types/tasknotes-settings.md']);
    const again=cli(second,'apply-pack',pack,...opts,'--assessment-digest',recheck.assessment_digest,'--apply');
    assert.deepEqual(again.applied,[]);

    // A single application can keep its public vocabulary through this
    // upgrade. A local date-time, the pre-existing body and the original
    // aliases should all survive the opposite host reopening the file.
    const path='Tasks/Rehearsal 0.md',ref='tasknotes.task@0.3.0-rc.7';
    const v=cli(first,'get-contract',path,ref);
    const due='2027-04-02T08:15',fields=JSON.stringify({due});
    const mapping=cli(first,'map-contract',path,ref,fields);
    assert.deepEqual(mapping.patch,{date_due:due});
    const edit=cli(second,'update-contract',path,ref,fields,'--if-revision',v.revision,
      '--if-contract-digest',v.contract_digest,'--if-implementation-digest',v.implementation_digest,'--apply');
    assert.deepEqual(edit.applied,[path]);
    assert.equal(edit.results[0].contract_record.fields.due,due);
    assert.equal(edit.results[0].frontmatter.date_due,due);
    assert.ok(!Object.hasOwn(edit.results[0].frontmatter,'due'));
    assert.equal(edit.results[0].frontmatter.date_created,'2025-10-04T08:00:00Z');
    assert.equal(edit.results[0].body,'My notes.\n');
    const reopened=cli(first,'get-contract',path,ref);
    assert.equal(reopened.fields.due,due);
    assert.equal(reopened.fields.dateModified,edit.results[0].frontmatter.dateModified);
    assert.notEqual(reopened.revision,v.revision);
    for(const key of Object.keys(notes))if(key!==path)assert.equal(text(key),files[key]);
    assert.equal(cli(second,'assess-pack',pack,...opts).status,'current');
    assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
}
if (!process.argv.includes('--dev') && !differences.length) {
  exerciseDirectory('standalone','wasm');
  exerciseDirectory('wasm','standalone');
  console.log('TaskNotes directory upgrade both ways, 36 untouched notes and 3 backups each, then one mapped due-date edit each');
}
