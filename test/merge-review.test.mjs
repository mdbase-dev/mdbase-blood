import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,openNativeSession,wasmSessions,nativeEngine,wasmEngine} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const engines={native:nativeEngine(binary),wasm:await wasmEngine(bytes)};
const sessions={native:f=>openNativeSession(f,{executable:binary}),wasm:await wasmSessions(bytes)};
const path='Current.md',to='New.md';
const base={path:'Old.md',document:'---\ntitle: A\npriority: 1\ntags: [a, b]\n---\nbase\n'};
const current='---\ntitle: B\npriority: 2\ntags: [b, c]\n---\ncurrent\n';
const incoming='---\ntitle: "C" # incoming\ntags: [a, d]\n---\nother\n';
const files={[path]:current,'ref.md':'See [[Current]].\n'};
const request={op:'save',path,base,document:incoming,to,update_refs:true};
const chosen=['incoming','current','current','incoming'];
const example='---\ntitle: "C" # incoming\npriority: 2\ntags: [c, d]\n---\ncurrent\n';
const catalog='---\nkind: mdbase.type\nname: sample\nmatch: {path_glob: "*.md"}\n'+
  'schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n'+
  '      priority: {type: integer, minimum: 0}\n      title: {type: string}\n'+
  '    allOf: [{properties: {labels: {allOf: [{uniqueItems: true}]}}}]\n'+
  'collection: {merge: {"/a~1b": min}, unique: [{field: title, enforce: write}]}\n'+
  'lifecycle: {on_update: {set: {edited: {now: true}}}}\n---\n';
const packet=(digest,choices=chosen)=>({...request,resolution:{digest,choices}});
const error=r=>r.results.at(-1).error;
const clock='2026-01-20T15:00:00Z';

for(const [backend,open] of Object.entries(sessions)){
  test(backend+' enumerates all 16 choices for a simultaneous rename, body change, field and deletion',async t=>{
    const db=await open(files);
    t.after(()=>db.close());
    const cold=new Collection(engines[backend],files);
    const {version}=db;
    const review=await db.previewMerge(path,base,incoming,{to});
    assert.deepEqual(review,cold.previewMerge(path,base,incoming,{to}));
    assert.deepEqual(review,new Collection(engines.wasm,files).previewMerge(path,base,incoming,{to}));
    assert.match(review.digest,/^sha256:[a-f0-9]{64}$/);
    assert.equal(review.path,path);
    assert.equal(review.current_revision,(await db.read(path)).revision);
    assert.equal(review.document,current.replace('[b, c]','[c, d]'));
    assert.deepEqual(review.conflicts.map(x=>[x.kind,x.field]),[['field','title'],['field','priority'],['body',null],['path',null]]);
    assert.deepEqual(review.conflicts[1].second,{missing:true});
    assert.deepEqual(review.conflicts[3].second,{text:to});
    assert.deepEqual(error(await db.plan(request)).details.conflicts,review.conflicts);
    for(let mask=0;mask<16;mask++){
      const choices=review.conflicts.map((_,i)=>(mask>>i)&1?'incoming':'current');
      const plan=await db.plan(packet(review.digest,choices));
      assert.equal(plan.valid,true);
      const note=plan.results[0];
      assert.equal(note.path,mask&8?to:path);
      assert.equal(note.frontmatter.title,mask&1?'C':'B');
      assert.equal(note.frontmatter.priority,mask&2?undefined:2);
      assert.deepEqual(note.frontmatter.tags,['c','d']);
      assert.equal(note.body,mask&4?'other\n':'current\n');
      assert.equal(note.document.includes('"C" # incoming'),!!(mask&1));
      assert.equal(plan.changes['ref.md'],mask&8?'See [[New]].\n':undefined);
    }
    assert.equal(db.version,version);
    assert.deepEqual(await db.snapshot(),files);
    const saved=await db.save(path,base,incoming,{to,update_refs:true,resolution:{digest:review.digest,choices:chosen}});
    assert.equal(saved.document,example);
    assert.deepEqual(await db.snapshot(),{[to]:example,'ref.md':'See [[New]].\n'});
    assert.equal(saved.references_updated.length,1);
  });

  test(backend+' refuses changed inputs, missing decisions, altered catalogs and path collisions',async t=>{
    const db=await open(files);
    t.after(()=>db.close());
    const {digest}=await db.previewMerge(path,base,incoming,{to});
    const correct=packet(digest);
    for(const change of [
      {resolution:{digest:'other',choices:chosen}},
      {base:{...base,document:base.document+' '}},
      {to:'changed.md'}, {base:{...base,path:'Earlier.md'}},
      {document:incoming.replace('# incoming','# incoming amended')},
    ]){
      const result=await db.run({...correct,...change});
      assert.equal(result.valid,false);
      assert.equal(error(result).details.reason,'merge_review');
    }
    for(const resolution of [
      null,{},true,'all',{digest,choices:[...chosen,'current']},{digest,choices:chosen.slice(1)},
      {digest,choices:[1,...chosen.slice(1)]},{digest,choices:['both',...chosen.slice(1)]},
      {digest,choices:chosen,other:true},{digest,choices:chosen.join(',')},
    ])assert.equal(error(await db.run({...correct,resolution})).code,'invalid_request');
    assert.deepEqual(await db.snapshot(),files);
    await db.sync({[to]:'occupied'});
    assert.equal(error(await db.run(correct)).code,'path_conflict');
    await db.sync({[to]:null,[path]:current+'later'});
    assert.equal(error(await db.run(correct)).details.reason,'merge_review');
    assert.equal((await db.sync({[path]:current,'_types/sample.md':catalog})).valid,true);
    assert.equal(error(await db.run(correct)).details.reason,'merge_review');
    assert.equal((await db.read(path)).document,current);
    assert.equal((await db.read('ref.md')).document,files['ref.md']);
  });

  test(backend+' keeps schema, unique, time and lifecycle decisions on the ordinary save path',async t=>{
    const db=await open({[path]:current,'used.md':'---\ntitle: C\n---\n','_types/sample.md':catalog});
    t.after(()=>db.close());
    const fields=['labels','edited','a/b','priority','tags'];
    assert.deepEqual(await db.mergeStrategies(path,fields),{
      strategies:{labels:'union',edited:'max','a/b':'min',priority:'conflict',tags:'union'}
    });
    const review=await db.previewMerge(path,base,incoming,{to});
    const duplicate=await db.run({...packet(review.digest),clock});
    assert.equal(error(duplicate).code,'duplicate_value');
    const unsafe=incoming.replace('tags:','priority: -1\ntags:');
    const invalid=await db.previewMerge(path,base,unsafe,{to});
    const plan=await db.run({...packet(invalid.digest,['current','incoming','current','current']),clock,document:unsafe});
    assert.equal(error(plan).code,'invalid_record');
    assert.equal((await db.read(path)).document,current);
    const saved=await db.save(path,base,incoming,{clock,to,resolution:{digest:review.digest,choices:['current','incoming','incoming','current']}});
    assert.equal(saved.frontmatter.edited,'2026-01-20T15:00:00.000Z');
    assert.equal(saved.frontmatter.title,'B');
    assert.equal(saved.body,'other\n');
    assert.equal(saved.path,path);
  });

  test(backend+' resolves whole malformed blocks, preserves valid nulls and handles conflict-free reviews',async t=>{
    const bad={path,document:'---\n- broken\n---\nbase\n'};
    const db=await open({[path]:current});
    t.after(()=>db.close());
    const incoming='---\ntitle: incoming\n---\nbase\n';
    const view=await db.previewMerge(path,bad,incoming);
    assert.deepEqual(view.conflicts.map(x=>x.kind),['frontmatter']);
    const first=await db.save(path,bad,incoming,{resolution:{digest:view.digest,choices:['incoming']}});
    assert.equal(first.document,'---\ntitle: incoming\n---\ncurrent\n');
    const other={path,document:'---\ntitle: original\n---\ncurrent\n'};
    const nullText='---\ntitle: null # keep key\n---\ncurrent\n';
    const second=await db.previewMerge(path,other,nullText);
    assert.deepEqual(second.conflicts[0].second,{value:null});
    const third=await db.save(path,other,nullText,{resolution:{digest:second.digest,choices:['incoming']}});
    assert.equal(third.document,nullText);
    const fourth=await db.previewMerge(path,third,nullText+'later');
    assert.deepEqual(fourth.conflicts,[]);
    await db.sync({[path]:nullText+'changed again'});
    const stale=await db.run({op:'save',path,base:third,document:nullText+'later',resolution:{digest:fourth.digest,choices:[]}});
    assert.equal(error(stale).details.reason,'merge_review');
  });
}

for(const [host,exe,flags] of [
  ['native',binary,[]],
  ...process.env.MDBASE_DEV?[]:[['node',process.execPath,['bin/mdbase-blood.mjs']]]
])test(host+' CLI reviews and applies one explicit resolution with link changes',t=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','review-')),dir=join(root,'notes');
  mkdirSync(dir);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const original=join(root,'opened.md');
  writeFileSync(original,base.document);
  for(const [name,source] of Object.entries(files))writeFileSync(join(dir,name),source);
  const cli=(code,...args)=>{
    const r=spawnSync(exe,[...flags,'-C',dir,...args],{input:incoming,encoding:'utf8'});
    assert.equal(r.status,code,r.stderr+' '+r.stdout.slice(0,240));
    return code===2?null:JSON.parse(r.stdout);
  };
  const args=[path,'-','--base',original,'--base-path',base.path,'--to',to];
  assert.deepEqual(cli(0,'strategies',path,'--select','title,tags').strategies,{title:'conflict',tags:'union'});
  cli(2,'merge',...args,'--apply');
  const review=cli(0,'merge',...args);
  assert.deepEqual(review,new Collection(engines.wasm,files).previewMerge(path,base,incoming,{to}));
  const opts=[...args,'--update-refs','--resolution',JSON.stringify({digest:review.digest,choices:chosen})];
  assert.equal(cli(0,'save',...opts).changes[to],example);
  assert.equal(existsSync(join(dir,to)),false);
  assert.equal(readFileSync(join(dir,path),'utf8'),current);
  writeFileSync(join(dir,path),current+'newer');
  assert.equal(cli(1,'save',...opts,'--apply').valid,false);
  assert.equal(readFileSync(join(dir,path),'utf8'),current+'newer');
  writeFileSync(join(dir,path),current);
  assert.equal(cli(0,'save',...opts,'--apply').valid,true);
  assert.equal(readFileSync(join(dir,to),'utf8'),example);
  assert.equal(existsSync(join(dir,path)),false);
  assert.equal(readFileSync(join(dir,'ref.md'),'utf8'),'See [[New]].\n');
});
