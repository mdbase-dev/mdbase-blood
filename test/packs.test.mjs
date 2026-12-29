import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cpSync,existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,loadTypePack,decodeTypePack,loadEngine,openDirectory,openSession} from '../lib/node.mjs';

const root='examples/packs/reading',v1=join(root,'v1'),v2=join(root,'v2');
const book='Book.md',target='_types/book.md',lock='mdbase.lock.yaml';
const example='---\ntype: book\ntitle: The Waves\n---\nNotes on the opening.\n';
const files={[book]:example,'mdbase.yaml':'spec_version: "0.3.0"\n'};
const digest=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const text=(dir,name)=>readFileSync(join(dir,name),'utf8');
const scratch=t=>{
  const path=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','pack-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  for(const [key,data] of Object.entries(files))writeFileSync(join(path,key),data);
  return path;
};
const routes={
  standalone:['build/mdbase'],
  wasm:[process.execPath,'bin/mdbase-blood.mjs'],
  nodeNative:[process.execPath,'bin/mdbase-blood.mjs','--native']
};
function cli(route,dir,args,expected=0) {
  const [cmd,...prefix]=routes[route];
  const {status,stdout,stderr,error}=spawnSync(cmd,[...prefix,'-C',dir,...args],{encoding:'utf8',timeout:30000});
  if(error)throw error;
  assert.equal(status,expected,JSON.stringify({route,args,stderr,stdout}).slice(0,500));
  return expected===2?stderr:JSON.parse(stdout);
}
const apply=(folder,review,...opts)=>['apply-pack',folder,'--assessment-digest',review.assessment_digest,...opts];

for (const backend of ['wasm','native']) {
  test(backend+' reviewed packs refresh membership and defaults after commit only',async t=>{
    const engine=await loadEngine(backend);
    const first=loadTypePack(engine,v1),next=loadTypePack(engine,v2);
    assert.deepEqual(Object.keys(first.assets).sort(),['mdbase-pack.yaml','types/book.md']);
    const cold=new Collection(engine,files);
    const db=await openSession(files,{backend});
    t.after(()=>db.close());
    const review=cold.assessTypePack(first);
    assert.deepEqual(review,await db.assessTypePack(first));
    assert.ok(review.applicable);
    const before=db.version;
    await db.applyTypePack(first,review.assessment_digest,{dry_run:true});
    assert.deepEqual(await db.snapshot(),files);
    assert.equal(before,db.version);
    assert.deepEqual(cold.applyTypePack(first,review.assessment_digest),await db.applyTypePack(first,review.assessment_digest));
    assert.deepEqual(cold.snapshot(),await db.snapshot());
    assert.equal((await db.read(book)).effective_frontmatter.status,'unread');
    assert.equal((await db.readResource(lock)).revision,review.lock_digest);
    await assert.rejects(db.applyTypePack(first,review.assessment_digest),/concurrent_modification/);
    const version=db.version;
    const recheck=await db.assessTypePack(first);
    assert.equal(recheck.status,'current');
    await db.applyTypePack(first,recheck.assessment_digest);
    assert.equal(version,db.version);
    const upgrade=await db.assessTypePack(next);
    assert.equal(upgrade.status,'upgrade');
    assert.equal(upgrade.resources[0].upgrade_baseline_version,1);
    const local='Personal notes.\n';
    const file=await db.readResource(target);
    await db.putResource(target,file.document+local,{base_revision:file.revision});
    await assert.rejects(db.applyTypePack(next,upgrade.assessment_digest),/concurrent_modification/);
    const opts={preserve_seed_targets:[target]};
    const keep=await db.assessTypePack(next,opts);
    assert.deepEqual(keep.actions,['preserve']);
    await assert.rejects(db.applyTypePack(next,keep.assessment_digest),/concurrent_modification/);
    const fresh=await db.assessTypePack(next);
    await db.applyTypePack(next,fresh.assessment_digest);
    assert.equal((await db.readResource(target)).document,next.assets['types/book.md']+local);
    assert.equal((await db.assessTypePack(first)).applicable,false);
    assert.equal((await db.assessTypePack(first,{allow_downgrade:true})).status,'downgrade');
    assert.equal((await db.snapshot())[book],example);
  });
}

for (const [start,end] of [['standalone','wasm'],['wasm','nodeNative'],['nodeNative','standalone']]) {
  test(start+' review can be confirmed by '+end+' with exact source and lock revisions',t=>{
    const dir=scratch(t);
    const args=['--installed-by','org.example.library'];
    const review=cli(start,dir,['assess-pack',v1,...args]);
    assert.equal(review.status,'install');
    assert.equal(review.applicable,true);
    assert.equal(review.resources[0].live,null);
    const planned=cli(end,dir,apply(v1,review,...args));
    assert.deepEqual(planned.applied,[]);
    assert.equal(digest(planned.changes[lock]),review.lock_digest);
    assert.equal(existsSync(join(dir,target)),false);
    cli(end,dir,['apply-pack',v1,'--apply'],2);
    assert.equal(cli(end,dir,apply(v1,review,'--apply'),1).error.code,'concurrent_modification');
    assert.equal(existsSync(join(dir,lock)),false);
    const saved=cli(end,dir,apply(v1,review,...args,'--apply'));
    assert.deepEqual(saved.changes,planned.changes);
    assert.equal(digest(text(dir,lock)),review.lock_digest);
    assert.equal(text(dir,target),text(v1,'types/book.md'));
    assert.equal(cli(start,dir,['read',book]).effective_frontmatter.status,'unread');
    const second=cli(end,dir,['assess-pack',v2]);
    const local=text(dir,target).replace('      title:','      shelf: {type: string}\n      title:')+'Local notes.\n';
    writeFileSync(join(dir,target),local);
    assert.equal(cli(start,dir,apply(v2,second,'--apply'),1).error.code,'concurrent_modification');
    assert.equal(text(dir,target),local);
    assert.equal(digest(text(dir,lock)),review.lock_digest);
    const fresh=cli(end,dir,['assess-pack',v2]);
    assert.equal(fresh.resources[0].live,digest(local));
    assert.equal(fresh.resources[0].upgrade_baseline_version,1);
    cli(start,dir,apply(v2,fresh,'--apply'));
    assert.match(text(dir,target),/shelf:/);
    assert.match(text(dir,target),/pages:/);
    assert.match(text(dir,target),/Local notes\.\n$/);
    assert.equal(digest(text(dir,target)),fresh.resources[0].result);
    assert.equal(text(dir,book),example);
    const current=cli(end,dir,['assess-pack',v2]);
    assert.equal(current.status,'current');
    const repeated=cli(start,dir,apply(v2,current,'--apply'));
    assert.deepEqual(repeated.applied,[]);
    assert.deepEqual(repeated.changes,{});
    assert.equal(existsSync(join(dir,'.mdbase-blood-txn')),false);
  });
}

test('directory writes reject duplicate seed names even when a pack review permits moving the target', async t=>{
  const dir=scratch(t);
  cli('wasm',dir,apply(v1,cli('standalone',dir,['assess-pack',v1]),'--apply'));
  const other='_types/also-book.md',overrides={[target]:other};
  const opts=['--target-overrides',JSON.stringify(overrides)];
  const review=cli('standalone',dir,['assess-pack',v1,...opts]);
  assert.equal(review.status,'reconfigure');
  assert.ok(review.applicable);
  assert.equal(review.staged_catalog.valid,false);
  assert.deepEqual(review.staged_catalog.diagnostics[0].details.paths,[other,target]);
  for(const route of ['standalone','wasm']) {
    const result=cli(route,dir,apply(v1,review,...opts,'--apply'),1);
    assert.equal(result.valid,false);
    assert.deepEqual(result.applied,[]);
    assert.equal(existsSync(join(dir,other)),false);
  }
  const engine=await loadEngine();
  const proposal=openDirectory(engine,dir).plan({...loadTypePack(engine,v1),op:'apply_type_pack',
    assessment_digest:review.assessment_digest,target_overrides:overrides});
  assert.equal(proposal.valid,false);
  assert.throws(()=>proposal.apply(),/failed plan/);
});

test('hosts open only declared UTF-8 files and refuse links, hidden paths and nested collections',async t=>{
  const dir=scratch(t),engine=await loadEngine();
  const pack=join(dir,'pack');
  cpSync(v1,pack,{recursive:true});
  writeFileSync(join(pack,'unused.bin'),Buffer.of(0xff));
  symlinkSync('missing',join(pack,'ignored-link'));
  assert.equal(Object.keys(loadTypePack(engine,pack).assets).length,2);
  const run=expected=>{
    for(const route of ['standalone','wasm'])cli(route,dir,['assess-pack',pack],expected);
  };
  run(0);
  const manifest=text(pack,'mdbase-pack.yaml'),set=s=>writeFileSync(join(pack,'mdbase-pack.yaml'),s);
  for(const bad of ['../Book.md','/Book.md','./book.md','types/.private','node_modules/one']){
    set(manifest.replace('types/book.md',bad));
    assert.throws(()=>loadTypePack(engine,pack));
    run(2);
  }
  set(manifest);
  const nested=join(pack,'types','mdbase.yaml'),source=join(pack,'types/book.md');
  writeFileSync(nested,files['mdbase.yaml']);
  run(2);
  rmSync(nested);
  writeFileSync(source,Buffer.of(0xff));
  run(2);
  rmSync(source);
  symlinkSync('../../Book.md',source);
  run(2);
  rmSync(join(pack,'types'),{recursive:true});
  symlinkSync('..',join(pack,'types'));
  run(2);
  assert.equal(existsSync(join(dir,lock)),false);
});

function provisions() {
  const source='types/book.md',document=text(v1,source);
  const manifest={kind:'mdbase.type-pack',id:'dev.mdbase.reading',version:'1.0.0',name:'Reading list',
    resources:[{kind:'type',mode:'seed',source,target,digest:digest(document)}]};
  const client={manifest,resources:[{source,document}],provides:[{id:'reading'}]};
  const browser={manifest:text(v1,'mdbase-pack.yaml'),sources:{[source]:document}};
  return {client,browser,source,document};
}

test('directory packs and both inline formats have one review digest across CLI hosts',async t=>{
  const dir=scratch(t),engine=await loadEngine();
  const {client,browser}=provisions();
  const named=['client.json','wasm.json'].map((name,i)=>{
    const path=join(dir,name);
    writeFileSync(path,(i?'\uFEFF':'')+JSON.stringify(i?browser:client,null,2)+'\n');
    return path;
  });
  const db=new Collection(engine,files);
  const review=db.assessTypePack(loadTypePack(engine,v1));
  for(const [i,body] of [client,browser].entries()){
    const decoded=decodeTypePack(engine,body);
    assert.deepEqual(decoded,loadTypePack(engine,named[i]));
    assert.deepEqual(db.assessTypePack(decoded),review);
    assert.deepEqual(db.execute({op:'assess_type_pack',provision:body}),review);
    for(const route of ['standalone','wasm','nodeNative']){
      const a=cli(route,dir,['assess-pack',named[i]]);
      assert.equal(a.assessment_digest,review.assessment_digest);
    }
  }
  const result=cli('wasm',dir,apply(named[0],review,'--apply'));
  assert.equal(result.applied.length,2);
  assert.equal(text(dir,target),browser.sources['types/book.md']);
  assert.equal(cli('standalone',dir,['assess-pack',named[1]]).status,'current');
});

test('invalid, duplicated and unlisted JSON sources cannot install a pack',async t=>{
  const dir=scratch(t),engine=await loadEngine();
  const {client,browser,source,document}=provisions(),[resource]=client.resources;
  const path=join(dir,'inline.json'),link=join(dir,'alias.json');
  const bad=[
    {...client,resources:[]},
    {...client,extra:true},
    {...client,resources:[resource,resource]},
    {...client,resources:[{...resource,other:true}]},
    {...client,resources:[{source:'../book.md',document}]},
    {...client,resources:[{source,document:null}]},
    {...browser,resources:[]},
    {...browser,sources:{...browser.sources,unknown:'unlisted'}},
    {...browser,sources:{[source]:document+' '}},
    {...browser,sources:{[source]:null}},
    JSON.stringify(browser).replace('{"manifest":','{"manifest":"bad","manifest":'),
    JSON.stringify(browser).replace('"manifest":','manifest:'),
    '{"manifest":null}', '[]', '', 'null'
  ];
  for(const input of bad){
    const s=typeof input==='string'?input:JSON.stringify(input);
    writeFileSync(path,s);
    assert.throws(()=>decodeTypePack(engine,input));
    assert.throws(()=>loadTypePack(engine,path));
    cli('standalone',dir,['assess-pack',path],2);
  }
  writeFileSync(path,JSON.stringify(client));
  symlinkSync('inline.json',link);
  for(const route of ['standalone','wasm'])cli(route,dir,['assess-pack',link],2);
  assert.equal(existsSync(join(dir,lock)),false);
});

test('the client uses configured folders and carries forward previously chosen destinations', async t=>{
  const dir=scratch(t),config='mdbase.yaml';
  writeFileSync(join(dir,config),files[config]+'settings: {types_folder: Specs/Types, contracts_folder: Specs/Contracts}\n');
  const configured=cli('standalone',dir,['assess-pack',v1]);
  assert.deepEqual(configured.target_overrides,{[target]:'Specs/Types/book.md'});
  assert.deepEqual(configured.staged_catalog.types,['book']);
  const overrides=['--target-overrides',JSON.stringify({[target]:'Specs/Types/literature.md'})];
  const custom=cli('wasm',dir,['assess-pack',v1,...overrides]);
  assert.notEqual(configured.assessment_digest,custom.assessment_digest);
  cli('standalone',dir,apply(v1,custom,...overrides,'--apply'));
  const second=cli('wasm',dir,['assess-pack',v2]);
  assert.equal(second.status,'upgrade');
  assert.deepEqual(second.target_overrides,custom.target_overrides);
  cli('standalone',dir,apply(v2,second,'--apply'));
  assert.equal(text(dir,'Specs/Types/literature.md'),text(v2,'types/book.md'));
  assert.equal(existsSync(join(dir,target)),false);
  assert.equal(cli('standalone',dir,['read',book]).effective_frontmatter.status,'unread');
});
