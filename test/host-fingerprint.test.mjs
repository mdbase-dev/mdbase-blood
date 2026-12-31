import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import * as fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {loadEngine,openDirectory} from 'mdbase-blood/node';
import {Collection} from 'mdbase-blood/local';
import {observeDirectory} from '../lib/directory.mjs';
import {fingerprint,verified,initialView,warmView,LocalInputs,sameInputs} from '../lib/local-input.mjs';

import {startGuard} from '../lib/local-guard.mjs';
import {snapshotView} from '../lib/local-input.mjs';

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

const limits={maxFiles:100000,maxBytes:64*1024*1024};

test('the read-only guard compares the last admitted bytes and exact set after a series of writes',async t=>{
  const root=fixture(t);
  const unicode='notes/💚.md';
  fs.writeFileSync(join(root,unicode),'\ufeffA\r\nβ\0x');
  fs.writeFileSync(join(root,'empty.md'),'');
  const control=initialView(root,limits);
  if(!control){t.skip('no statx birth time');return;}
  const {disk,guard}=await startGuard(root,limits);
  t.after(()=>guard.close());
  assert.deepEqual(disk,control);
  assert.equal(await guard.check(disk),true);
  const update=async changes=>{
    for(const [k,v] of Object.entries(changes)){
      if(v===null){
        fs.unlinkSync(join(root,k));
        delete disk.files[k];
      }else{
        fs.writeFileSync(join(root,k),v);
        disk.files[k]=v;
      }
    }
    guard.advance(disk,disk,Object.keys(changes));
    assert.equal(await guard.check(disk),true);
  };
  await update({[unicode]:'\ufeffA\r\n'+'β\n'.repeat(85000)+'\0x'});
  await update({'note.md':disk.files[unicode],[unicode]:null});
  await update({'note.md':null,'empty.md':'nonempty'});
  await update({'empty.md':'','new.md':'file'});
  fs.writeFileSync(join(root,'child','nested.md'),'nested collections are outside the comparison');
  assert.equal(await guard.check(disk),true);
  fs.writeFileSync(join(root,'new.md'),'File');
  assert.equal(await guard.check(disk),false);
  fs.writeFileSync(join(root,'new.md'),'file');
  assert.equal(await guard.check(disk),false,'a mismatch retires this guard');
});
test('a stopped guard, changed membership or an invalid observation cannot confirm a save',async t=>{
  const root=fixture(t);
  if(!initialView(root,limits)){t.skip('no statx birth time');return;}
  for(const change of [
    async ({guard})=>guard.close(),
    ()=>fs.writeFileSync(join(root,'other.md'),''),
    ()=>fs.unlinkSync(join(root,'empty.md')),
    ()=>fs.writeFileSync(join(root,'_types/data.txt'),'changed'),
    ()=>fs.unlinkSync(join(root,'child/mdbase.yaml')),
    ()=>fs.writeFileSync(join(root,'mdbase.yaml'),'# changed\n'),
  ]){
    fs.writeFileSync(join(root,'empty.md'),'');
    fs.mkdirSync(join(root,'_types'),{recursive:true});
    const observation=await startGuard(root,limits);
    t.after(()=>observation.guard.close());
    await change(observation);
    assert.equal(await observation.guard.check(observation.disk),false);
  }
  assert.equal(await startGuard(root,{...limits,maxFiles:1}),undefined);
  assert.equal(await startGuard(root,{...limits,maxBytes:1}),undefined);
});
test('guard body table rejects truncated, trailing, repeated or invalid source bytes',()=>{
  const row=['foo.md',1,'stamp','fileid','birth',0];
  const read=(rows,data)=>snapshotView([[],[],rows],limits,Buffer.from(data));
  assert.equal(read([row],''),undefined);
  assert.equal(read([row],'xx'),undefined);
  assert.equal(read([row,row],'xx'),undefined);
  assert.throws(()=>read([row],[255]),/not valid/i);
  assert.equal(read([row,['bar.md',...row.slice(1)]],'é'),undefined);
});
test('cold native observation agrees with the per-file scan on permissions, times, paths and content',async t=>{
  const root=fixture(t);
  fs.writeFileSync(join(root,'😀.MD'),'\ufeffÄ\r\n💚\0');
  fs.writeFileSync(join(root,'notes/empty.md'),'');
  fs.writeFileSync(join(root,'notes/OLD.md'),'old');
  fs.utimesSync(join(root,'notes/OLD.md'),new Date(-321),new Date(-321));
  fs.mkdirSync(join(root,'_types'));
  fs.writeFileSync(join(root,'_types/data.txt'),'extra');
  fs.writeFileSync(join(root,'View.base'),'# view');
  fs.writeFileSync(join(root,'不.json'),'"x"');
  fs.symlinkSync('0.md',join(root,'notes/link.md'));
  const ordinary=observeDirectory(engine,root,limits,undefined,new LocalInputs());
  const native=initialView(root,limits);
  if(native===undefined){
    const result=spawnSync('build/mdbase',['--host-snapshot',root],{encoding:'utf8'});
    if(process.platform==='linux' && /Cannot get birth time|Entry changed during observation/.test(result.stderr)) {
      const sample=fs.lstatSync(join(root,'notes/1.md'),{bigint:true});
      if(sample.birthtimeNs!==sample.ctimeNs && sample.birthtimeNs>0n)assert.fail(result.stderr);
    }else if(process.platform==='linux')assert.fail(result.stderr);
    return;
  }
  assert.deepEqual(native,ordinary);
  const observed=await startGuard(root,limits);
  t.after(()=>observed?.guard?.close());
  assert.deepEqual(observed?.disk,ordinary);
  assert.equal(observed.frame[0].toString('ascii',0,4),'MDF1');
  const warmed=observeDirectory(engine,root,limits,native,new LocalInputs());
  assert.ok(sameInputs(native,warmed));
  assert.equal(initialView(root,{...limits,maxBytes:64}),undefined);
  assert.equal(initialView(root,{...limits,maxFiles:2}),undefined);
  for(const bytes of [Buffer.of(254,255),'é'.repeat(524289)]){
    fs.writeFileSync(join(root,'broken.md'),bytes);
    assert.equal(initialView(root,limits),undefined);
    assert.equal(await startGuard(root,limits),undefined);
  }
  fs.unlinkSync(join(root,'broken.md'));
  fs.writeFileSync(join(root,'nul.md'),'unportable');
  assert.equal(initialView(root,limits),undefined);
  assert.equal(await startGuard(root,limits),undefined);
});

test('warm native observation reuses only identical sources and rereads every change',{skip:process.platform!=='linux'},t=>{
  const root=fixture(t);
  const write=(name,v)=>fs.writeFileSync(join(root,name),v);
  const ordinary=prev=>observeDirectory(engine,root,limits,prev,new LocalInputs());
  write('💡.md','\ufeffyes 🗺️\r\n');
  write('old.md','');
  fs.utimesSync(join(root,'old.md'),new Date(-12345),new Date(-12345));
  const first=ordinary();
  assert.equal(warmView(root,first,limits),first);
  assert.equal(warmView(root,first,{...limits,maxFiles:first.count-1}),undefined);
  assert.equal(warmView(root,first,{...limits,maxBytes:first.bytes-1}),undefined);
  write('child/nested.md','does not belong to this collection');
  assert.equal(warmView(root,first,limits),first);
  const before=fs.statSync(join(root,'notes/139.md'));
  write('notes/139.md','note 999\n');
  fs.utimesSync(join(root,'notes/139.md'),before.atime,before.mtime);
  write('💡.md','\0☀️\r\n');
  write('old.md','old');
  write('swap','note 0\n');
  fs.renameSync(join(root,'swap'),join(root,'notes/0.md'));
  for(let i=1;i<139;i+=7)write('notes/'+i+'.md','change '+i+'\n');
  const second=warmView(root,first,limits);
  assert.ok(second);
  assert.deepEqual(second,ordinary(first));
  assert.notEqual(second.sources.get('notes/0.md'),first.sources.get('notes/0.md'));
  assert.equal(second.sources.get('notes/2.md'),first.sources.get('notes/2.md'));
  assert.equal(first.files['notes/139.md'],'note 139\n');
  assert.equal(second.files['notes/139.md'],'note 999\n');
  assert.equal(warmView(root,second,limits),second);
  assert.equal(warmView(root,first,{...limits,maxBytes:second.bytes-1}),undefined);
});

test('warm comparison defers new names, refused inputs, layout edits and transactions to admission',{skip:process.platform!=='linux'},t=>{
  const root=fixture(t),file=name=>join(root,name);
  const first=observeDirectory(engine,root,limits,undefined,new LocalInputs());
  const defer=()=>assert.equal(warmView(root,first,limits),undefined);
  fs.mkdirSync(file('.mdbase-blood-txn'));
  defer();
  fs.rmdirSync(file('.mdbase-blood-txn'));
  fs.renameSync(file('notes/14.md'),file('notes/nul.md'));
  defer();
  assert.equal(verified(root,first),false);
  fs.renameSync(file('notes/nul.md'),file('notes/14.md'));
  fs.renameSync(file('child'),file('other'));
  defer();
  fs.renameSync(file('other'),file('child'));
  const name=file('notes/12.md');
  fs.unlinkSync(name);
  fs.symlinkSync('13.md',name);
  defer();
  fs.unlinkSync(name);
  for(const bytes of [Buffer.of(254,255),'é'.repeat(524289)]) {
    fs.writeFileSync(name,bytes);
    defer();
  }
  fs.writeFileSync(name,'ok');
  assert.ok(warmView(root,first,limits));
  fs.appendFileSync(file('mdbase.yaml'),'# touched\n');
  defer();
});

for(const backend of ['native','wasm']){
  test(backend+' rescan reports changed records exactly once, then rechecks the catalog',async t=>{
    const root=fixture(t),db=await Collection.open(root,{backend});
    t.after(()=>db.close());
    const prior=await db.get('notes/125.md');
    const start=await db.changes();
    const put=(path,text)=>fs.writeFileSync(join(root,path),text);
    put('notes/125.md','one\n');
    put('notes/4.md','two\n');
    put('child/nested.md','ignore');
    await db.rescan();
    assert.equal((await db.get(prior)).body,'one\n');
    const page=await db.changes(start.cursor);
    assert.deepEqual(page.changes.map(c=>c.path).sort(),['notes/125.md','notes/4.md']);
    await db.rescan();
    assert.deepEqual((await db.changes(page.cursor)).changes,[]);
    fs.mkdirSync(join(root,'_types'));
    put('_types/bad.md','---\nfields: [\n---\n');
    put('notes/125.md','held until repair\n');
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,false);
    assert.equal((await db.get(prior)).body,'one\n');
    fs.unlinkSync(join(root,'_types/bad.md'));
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    assert.equal((await db.get(prior)).body,'held until repair\n');
    assert.equal((await db.get(prior)).id,prior.id);
  });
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

test('Linux journal checks require the current rename and cover all visible directories',{
  skip:process.platform!=='linux'
},async t=>{
  const root=fixture(t);
  fs.mkdirSync(join(root,'empty'));
  const instance=await startGuard(root,limits,true);
  if(!instance?.guard){t.skip('guard unavailable');return;}
  const {disk,guard}=instance;
  t.after(()=>guard.close());
  const journal=join(root,'.mdbase-blood-txn');
  const check=async(id,requested=id)=>{
    const staging=join(root,'.mdbase-blood-preparing-'+id);
    fs.mkdirSync(staging);
    fs.renameSync(staging,journal);
    try{return await guard.check(disk,requested);}
    finally{fs.rmdirSync(journal);}
  };
  assert.equal(await check('first'),true);
  if(guard.lastCheck!=='events'){t.skip('native notifications unavailable');return;}
  assert.equal(await check('second','first'),true);
  assert.equal(guard.lastCheck,'folder');
  assert.equal(await guard.check(disk,'second'),true);
  assert.equal(guard.lastCheck,'folder');
  const name='notes/36.md';
  fs.writeFileSync(join(root,name),disk.files[name]);
  assert.equal(await check('third'),true);
  assert.equal(guard.lastCheck,'events');
  fs.mkdirSync(join(root,'new-directory'));
  assert.equal(await check('fourth'),true);
  assert.equal(guard.lastCheck,'folder');
  assert.equal(await check('fifth'),true);
  assert.equal(guard.lastCheck,'events');
  fs.writeFileSync(join(root,'new-directory','edited.md'),'outside\n');
  assert.equal(await check('sixth'),false);
  assert.equal(guard.lastCheck,undefined);
});

test('missing notifications and an overflowing batch force a full comparison',{
  skip:process.platform!=='linux'
},async t=>{
  const root=fixture(t);
  const instance=await startGuard(root,limits,true);
  if(!instance?.guard){t.skip('guard unavailable');return;}
  const {disk,guard}=instance;
  t.after(()=>guard.close());
  const staged=join(root,'.mdbase-blood-preparing-visit'),published=join(root,'.mdbase-blood-txn');
  // More than one 64 KiB read, irrespective of coalescing. The notes
  // themselves are unchanged, so the ordinary comparison still succeeds.
  for(let n=0;n<1400;n++)fs.writeFileSync(join(root,'.ignored-'+n),'');
  fs.mkdirSync(staged);
  fs.renameSync(staged,published);
  assert.equal(await guard.check(disk,'visit'),true);
  assert.equal(guard.lastCheck,'folder');
  fs.rmdirSync(published);
  fs.writeFileSync(join(root,'notes/8.md'),'outside\n');
  assert.equal(await guard.check(disk,'visit'),false);
});

test('after a layout change a retained guard checks every byte and renews coverage',{
  skip:process.platform!=='linux'
},async t=>{
  const root=fixture(t);
  const instance=await startGuard(root,limits,true);
  if(!instance?.guard){t.skip('guard unavailable');return;}
  const {disk,guard}=instance;
  let view=disk;
  t.after(()=>guard.close());
  async function check(id){
    const staging=join(root,'.mdbase-blood-preparing-'+id),journal=join(root,'.mdbase-blood-txn');
    fs.mkdirSync(staging);
    fs.renameSync(staging,journal);
    try{return await guard.check(view,id);}
    finally{fs.rmdirSync(journal);}
  }
  assert.equal(await check('before'),true);
  const active=guard.lastCheck==='events';
  fs.mkdirSync(join(root,'added'));
  fs.renameSync(join(root,'notes/0.md'),join(root,'added/moved.md'));
  fs.writeFileSync(join(root,'notes/12.md'),'observed');
  const updated=initialView(root,limits);
  assert.equal(guard.rebase(view,updated),true);
  view=updated;
  assert.equal(await check('rearm'),true);
  assert.equal(guard.lastCheck,'folder');
  assert.equal(await check('clean'),true);
  if(active)assert.equal(guard.lastCheck,'events');
  fs.writeFileSync(join(root,'added/moved.md'),'outside');
  assert.equal(await check('retry'),false);
});
