import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,symlinkSync,truncateSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {loadEngine,openDirectory} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
function call(args,input='',expect=0,node=false){
  const r=spawnSync(node?process.execPath:binary,node?['bin/mdbase-blood.mjs','--compact',...args]:args,
    {input,encoding:'utf8',timeout:12000,maxBuffer:16*1024*1024});
  if(r.error)throw r.error;
  assert.equal(r.status,expect,args.join(' ')+' returned '+r.status+' '+r.stderr+' '+r.stdout.slice(0,350));
  return expect===2?r.stderr:r.stdout;
}
function root(t){
  const r=mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','native-'));
  t.after(()=>rmSync(r,{recursive:true,force:true}));
  return r;
}

test('native commands match the Node directory host, including write previews',t=>{
  const compare=(path,args,status=0,input='')=>{
    const run=node=>JSON.parse(call(['-C',path,...args],input,status,node));
    assert.deepEqual(run(false),run(true),args.join(' '));
  };
  const path='Tasks/Print maps.md';
  for(const op of [
    ['describe'],['types'],['validate'],['validate',path],['read',path],['views'],
    ['query','--where','status == "open"','--select','title,priority','--sort','priority'],
    ['query','--type','task','--limit','1','--offset','1','--sort=-priority','--body-in-results'],
    ['run','[{"op":"describe"},{"op":"query","limit":1}]']
  ])compare('examples/tasks',op);
  const actions=[
    {op:'update',path,patch:{priority:3}},
    {op:'rename',from:path,to:'Tasks/New maps.md',update_refs:true},
    {op:'create',path:'Tasks/New.md',frontmatter:{type:'task',title:'New',status:'open'}},
  ].map(op=>({...op,clock:'2026-01-02T03:04:05Z',seed:'00'.repeat(32)}));
  compare('examples/tasks',['run',JSON.stringify(actions)]);
  const dir=root(t);
  mkdirSync(join(dir,'Tasks'));
  for(const file of [path,'Tasks/Book a car.md'])writeFileSync(join(dir,file),readFileSync(join('examples/tasks',file)));
  for(const op of [
    ['update',path,'{"priority":3}'],['rename',path,'Tasks/Print survey maps.md','--update-refs'],
    ['create','Tasks/New.md','{"type":"task","title":"New","status":"open"}','--body','Body\n'],
    ['delete','Tasks/Book a car.md']
  ])compare(dir,op);
  compare('examples/tasks',['bases'],1);
  compare('examples/tasks',['read','missing.md'],1);
  compare('examples/tasks',['update',path,'{"priority":3}','--if-revision','stale'],1);
  compare('examples/bases',['bases']);
  compare('examples/bases',['base','Views/Estimates.base','0','--property-types','{"due":"date"}','--clock','2026-01-01T00:00:00Z']);
});

test('native scanner keeps original bytes and skips hidden files, links and nested collections',async t=>{
  const dir=root(t);
  const text='\ufeff---\r\nx: "🔭"\r\n---\r\nBody\r\n';
  writeFileSync(join(dir,'mdbase.yaml'),'spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, txt]\n');
  for (const p of ['sub','Node_Modules','.git','other'])mkdirSync(join(dir,p));
  for (const p of ['sub/Å.md','test.txt','root.md'])writeFileSync(join(dir,p),text);
  for (const p of ['other/mdbase.yaml','other/invalid.md','.git/skip.md','Node_Modules/skip.md','skip.wav','.hidden.md'])
    writeFileSync(join(dir,p),Buffer.of(255));
  symlinkSync('root.md',join(dir,'link.md'));
  symlinkSync('sub',join(dir,'linkdir'));
  symlinkSync('missing',join(dir,'dangling.md'));
  if(process.platform==='linux')writeFileSync(Buffer.concat([Buffer.from(join(dir,'other')+'/'),Buffer.of(255)]),'');
  const expected=openDirectory(await loadEngine(),dir).files;
  const [opened,cut]=call(['-C',dir,'session'],'{"action":"snapshot"}\n').trim().split('\n').map(JSON.parse);
  assert.equal(opened.catalog.records,3);
  const parent=root(t);
  symlinkSync(resolve(dir),join(parent,'alias'));
  assert.deepEqual(JSON.parse(call(['-C',join(parent,'alias'),'describe'])),opened.catalog);
  assert.equal(cut.files['sub/Å.md'],text);
  assert.equal(cut.files['other/mdbase.yaml'],'');
  assert.deepEqual(cut.files,{...expected});
  assert.equal(JSON.parse(call(['-C',dir,'eval','root.md','x'])).value,'🔭');
});

test('native session holds edits in memory, stale guards and invalid frames leave it usable',t=>{
  const dir=root(t);
  const source='---\ntitle: Draft\n---\n🪐\n';
  writeFileSync(join(dir,'a.md'),source);
  const update={op:'update',path:'a.md',patch:{title:'Done'}};
  const query={op:'query',where:'title == "Done"'};
  const reply=call(['-C',dir,'session'],[
    {action:'plan',operations:[update,query]},
    {action:'snapshot'},
    {action:'run',if_version:1,operations:[update,query]},
    {action:'run',if_version:1,operations:[update]},
    {action:'snapshot'}
  ].map(x=>JSON.stringify(x)).join('\n').replace('\n','\n[broken\n'));
  const [opened,plan,bad,before,applied,stale,after]=reply.trim().split('\n').map(JSON.parse);
  assert.equal(opened.version,1);
  assert.deepEqual(plan.results[1].paths,['a.md']);
  assert.equal(bad.error.code,'invalid_request');
  assert.equal(before.files['a.md'],source);
  assert.equal(applied.version,2);
  assert.equal(stale.error.code,'concurrent_modification');
  assert.equal(after.files['a.md'],source.replace('Draft','Done'));
  const run=JSON.parse(call(['-C',dir,'run','-'],JSON.stringify([update,query])));
  assert.deepEqual(run.results[1].paths,['a.md']);
  assert.deepEqual(run.applied,[]);
  assert.deepEqual(run.changes,after.files);
  const saved=JSON.parse(call(['-C',dir,'save','a.md','-','--base',join(dir,'a.md')],source.replace('Draft','Edited')));
  assert.equal(saved.changes['a.md'],source.replace('Draft','Edited'));
  assert.equal(readFileSync(join(dir,'a.md'),'utf8'),source);
});

test('native CLI rejects malformed arguments, oversized or unreadable input and transactions',t=>{
  const dir=root(t);
  assert.match(call(['--help']),/files unchanged/);
  const fail=(...args)=>call(['-C',dir,...args],'',2);
  for (const command of [['query','--limit','-2'],['update','a.md','[]'],['validate','--where','true'],
    ['create','x.md','{bad'],['run','[]'],['delete','x.md','--apply=false'],['query','--apply'],['read'],['unknown']])
    assert.match(fail(...command),/mdbase-blood/);
  writeFileSync(join(dir,'bad.md'),Buffer.of(255));
  assert.match(fail('describe'),/UTF-8/);
  mkdirSync(join(dir,'.mdbase-blood-txn'));
  assert.match(fail('read','bad.md'),/transaction/);
  rmSync(join(dir,'.mdbase-blood-txn'),{recursive:true});
  truncateSync(join(dir,'bad.md'),64*1024*1024+1);
  assert.match(fail('describe'),/64 MiB/);
  symlinkSync('bad.md',join(dir,'mdbase.yaml'));
  assert.match(fail('describe'),/regular file/);
});

test('native apply is explicit, fully validated and conditional on the supplied revision',t=>{
  const dir=root(t);
  const run=(args,code=0,input='')=>JSON.parse(call(['-C',dir,...args],input,code));
  const path='Journal/🪴.md';
  const file=join(dir,path);
  const create=['create',path,'{"title":"Day one"}','--body','Contents\r\n'];
  assert.deepEqual(run(create).applied,[]);
  assert.equal(existsSync(file),false);
  const made=run([...create,'--apply']);
  assert.deepEqual(made.applied,[path]);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(readFileSync(file,'utf8'),made.changes[path]);
  const {revision}=run(['read',path]);
  chmodSync(file,0o640);
  const op=['update',path,'{"priority":3}','--if-revision',revision,'--apply'];
  const changed=run(op);
  assert.deepEqual(changed.applied,[path]);
  assert.equal(statSync(file).mode&0o777,0o640);
  const bytes=readFileSync(file);
  assert.equal(run(op,1).valid,false);
  const data=JSON.stringify([{op:'update',path,patch:{priority:9}},{op:'delete',path:'gone.md'}]);
  const failure=run(['run','-','--apply'],1,data);
  assert.equal(failure.valid,false);
  assert.deepEqual(failure.applied,[]);
  assert.deepEqual(readFileSync(file),bytes);
  const edited=join(dir,'.edited');
  writeFileSync(edited,bytes.toString().replace('Contents','Updated contents'));
  const saved=run(['save',path,edited,'--base',file,'--apply']);
  assert.match(readFileSync(file,'utf8'),/Updated contents\r\n/);
  assert.deepEqual(saved.applied,[path]);
  const renamed=run(['rename',path,'new.md','--apply']);
  assert.deepEqual(renamed.applied,[path,'new.md']);
  assert.equal(existsSync(file),false);
  assert.deepEqual(run(['delete','new.md','--apply']).applied,['new.md']);
  assert.equal(existsSync(join(dir,'new.md')),false);
  assert.deepEqual(run(['recover','--apply']),{status:'clean',steps:[],applied:false});
  assert.deepEqual(readdirSync(dir).filter(k=>k.startsWith('.mdbase-blood-')),[]);
});

test('native apply refuses links and nested collection destinations without leaving a lock',t=>{
  const dir=root(t),other=root(t);
  writeFileSync(join(other,'example.md'),'external');
  symlinkSync(other,join(dir,'linked'));
  symlinkSync(join(other,'example.md'),join(dir,'link.md'));
  linkSync(join(other,'example.md'),join(dir,'shared.md'));
  const invoke=(...args)=>call(['-C',dir,...args,'--apply'],'',2);
  assert.match(invoke('create','linked/new.md','{}'),/unsafe/i);
  assert.match(invoke('create','link.md','{}'),/unsafe/i);
  assert.match(invoke('update','shared.md','{"x":"y"}'),/unsafe/i);
  assert.equal(readFileSync(join(other,'example.md'),'utf8'),'external');
  assert.equal(existsSync(join(other,'new.md')),false);
  mkdirSync(join(dir,'nested'));
  writeFileSync(join(dir,'nested/mdbase.yaml'),'spec_version: "0.3.0"\n');
  const invalid=JSON.parse(call(['-C',dir,'create','nested/new.md','{}','--apply'],'',1));
  assert.ok(invalid.error || invalid.valid===false);
  assert.equal(existsSync(join(dir,'nested/new.md')),false);
  assert.deepEqual(readdirSync(dir).filter(k=>k.startsWith('.mdbase-blood-')),[]);
});
