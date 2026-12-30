// Deliberately use the installed transports and binary, including the SQLite
// reader from the existing Node host. Each test creates its own collection.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import * as fs from 'node:fs';
import {Collection} from 'mdbase-blood/local';

const options={backend:'standalone'};
const binary='build/mdbase-local';
const guide=fs.readFileSync('templates/mdbase/README.md','utf8');
function folder(t) {
  const root=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','library-process-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function run(root,...args) {
  const reply=spawnSync(binary,['-C',root,...args],{encoding:'utf8',timeout:30000});
  assert.equal(reply.error,undefined);
  assert.equal(reply.signal,null,reply.stderr);
  const value=JSON.parse(reply.stdout);
  assert.equal(reply.status,value.error?1:0);
  return value;
}
const database=root=>join(root,'.mdbase','blood','blood-v1.sqlite');
const metadata=root=>join(root,'.mdbase','host.json');

test('only supplied real directories, regular SQLite files and safe sidecars can be opened',async t=>{
  const home=folder(t),link=join(home,'link'),real=join(home,'real');
  fs.mkdirSync(real); fs.symlinkSync(real,link);
  const invalid={code:'invalid_path'};
  for(const root of [link,join(link,'new'),join(link,'a','b')]) {
    await assert.rejects(Collection.init(root,{},options),invalid);
    assert.deepEqual(fs.readdirSync(real),[]);
  }
  const root=join(home,'actual');
  await (await Collection.init(root,{name:'R'},options)).close();
  await assert.rejects(Collection.open(root,{...options,stateDir:join(link,'new')}),invalid);
  assert.deepEqual(fs.readdirSync(real),[]);
  const db=database(root),outside=join(real,'outside.sqlite');
  fs.renameSync(db,outside);
  fs.chmodSync(outside,0o644);
  const prior=fs.readFileSync(outside);
  for(const create of [fs.symlinkSync,fs.linkSync]){
    create(outside,db);
    await assert.rejects(Collection.open(root,options),invalid);
    fs.unlinkSync(db);
    assert.deepEqual(fs.readFileSync(outside),prior);
    assert.equal(fs.statSync(outside).mode&0o777,0o644);
  }
  fs.copyFileSync(outside,db);
  for(const suffix of ['-shm','-wal','-journal']) {
    fs.symlinkSync(outside,db+suffix);
    await assert.rejects(Collection.open(root,options),invalid);
    assert.deepEqual(fs.readFileSync(outside),prior);
    fs.unlinkSync(db+suffix);
  }
  assert.equal(fs.existsSync(metadata(root)),false);
});

test('writer lease survives takeover attempts, notices a replaced announcement, and leaves the replacement alone',async t=>{
  const root=folder(t),first=await Collection.init(root,{},options);
  t.after(()=>first.close());
  await assert.rejects(Collection.open(join(root,'missing'),options),{code:'not_a_collection',help:/init/});
  await assert.rejects(Collection.open(root,options),{code:'already_hosted',details:{host:'library',stale:false}});
  const descriptor=metadata(root);
  assert.equal(JSON.parse(fs.readFileSync(descriptor)).host,'library');
  for(const backend of ['native','wasm','standalone']) {
    await assert.rejects(Collection.open(root,{backend,takeOver:true}),{code:'already_hosted'});
  }
  const other='{"host":"obsidian","pid":1,"since_ms":0,"heartbeat_ms":0}';
  fs.renameSync(descriptor,descriptor+'.old');
  fs.writeFileSync(descriptor,other);
  await assert.rejects(first.create({path:'Never.md'}),{code:'already_hosted'});
  await first.close();
  assert.equal(fs.existsSync(join(root,'Never.md')),false);
  assert.equal(fs.readFileSync(descriptor,'utf8'),other);
  await assert.rejects(Collection.open(root,options),{code:'already_hosted',details:{host:'obsidian',stale:true}});
  await (await Collection.open(root,{...options,takeOver:true})).close();
  assert.equal(fs.existsSync(descriptor),false);
});

test('the native reader upgrades v1/v2 stores atomically and rejects an unknown application before changing permissions',async t=>{
  const root=folder(t);
  const initial=await Collection.init(root,{}, {backend:'native'});
  const prior=await initial.create({path:'R.md',body:'x'});
  await initial.close();
  const file=database(root);
  for(const version of [1,2]){
    const sql=new DatabaseSync(file);
    try {
      sql.exec('DROP TABLE file_holds');
      if(version===1)sql.exec('DROP TABLE accepted');
      sql.exec('PRAGMA user_version='+version);
    } finally { sql.close(); }
    fs.chmodSync(file,0o644);
    assert.equal(run(root,'get','{"target":"R.md"}').ok.id,prior.id);
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    const verify=new DatabaseSync(file);
    try {
      assert.equal(verify.prepare('PRAGMA user_version').get().user_version,3);
      assert.equal(verify.prepare("SELECT count(*) AS n FROM accepted WHERE content IS NOT NULL AND typeof(content)='blob'").get().n,3);
    } finally { verify.close(); }
  }
  const sql=new DatabaseSync(file);
  sql.exec('PRAGMA application_id=1234'); sql.close();
  fs.chmodSync(file,0o644);
  const bytes=fs.readFileSync(file);
  await assert.rejects(Collection.open(root,options),{code:'store'});
  assert.equal(fs.statSync(file).mode&0o777,0o644);
  assert.deepEqual(fs.readFileSync(file),bytes);
});

test('startup, JSON frames and write authorization work without a Node folder host',t=>{
  const root=folder(t);
  assert.equal(run(root,'init','--name','Not: a field\n#').ok,root);
  assert.equal(fs.readFileSync(join(root,'_mdbase','README.md'),'utf8'),guide);
  const input={ops:[{op:'create',path:'Check.md',body:'🙂\n'}]};
  assert.equal(run(root,'apply',JSON.stringify(input)).error.code,'invalid_input');
  assert.equal(fs.existsSync(join(root,'Check.md')),false);
  const call=name=>JSON.stringify({name,input});
  const requests=[call('apply'),'{bad','{"name":"root","name":"status"}',call('status')].join('\n');
  const result=spawnSync(binary,['-C',root,'serve'],{input:requests,encoding:'utf8'});
  assert.equal(result.status,0);
  const [opening,denied,malformed,duplicate,good]=result.stdout.trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(opening.ok,root);
  assert.deepEqual([denied,malformed,duplicate].map(r=>r.error.code),['invalid_input','invalid_json','invalid_json']);
  assert.deepEqual(good.ok,{pending:0,unresolved:0,holds:0});
  assert.equal(fs.existsSync(join(root,'Check.md')),false);
  assert.equal(run(root,'--apply','apply',JSON.stringify(input)).ok[0].body,'🙂\n');
  assert.equal(fs.readFileSync(join(root,'Check.md'),'utf8'),'🙂\n');
});

test('a Node-created link, edited rename, refused disk save and large note survive both handoffs',async t=>{
  const root=folder(t);
  const a=await Collection.init(root,{name:'Keep',timezone:'Australia/Melbourne'},{backend:'wasm'});
  let big,record,other,source;
  const body='Ä'.repeat(524289);
  try {
    big=await a.create({path:'large.md',body});
    record=await a.create({path:'My.md',frontmatter:{title:'Hello'},body:'Hello\n'});
    other=await a.create({path:'Link.md',body:'[[My]]!'});
    source=await a.document(record);
  } finally {await a.close();}
  const {id}=record;
  const x=await Collection.open(root,options);
  const edited=source+'New text\n';
  try {
    assert.equal(await x.document({id}),source);
    assert.equal((await x.get('large.md')).id,big.id);
    assert.deepEqual((await x.links(record)).backlinks,[other.id]);
    fs.renameSync(join(root,'My.md'),join(root,'新.md'));
    fs.appendFileSync(join(root,'新.md'),'New text\n');
    await x.rescan();
    assert.equal((await x.get('My.md')).path,'新.md');
    assert.equal(await x.document(record),edited);
    fs.writeFileSync(join(root,'新.md'),Buffer.of(0xff,0));
    fs.writeFileSync(join(root,'large.md'),'Ö'.repeat(524289));
    await x.rescan();
    assert.equal(await x.document(record),edited);
    assert.equal((await x.get(big)).body,body);
    assert.deepEqual((await x.scanReport()).skipped,
      [{path:'large.md',reason:'oversized'},{path:'新.md',reason:'invalid_utf8'}]);
  } finally {await x.close();}
  const b=await Collection.open(root,{backend:'native'});
  try {
    assert.equal((await b.get('My.md')).id,id);
    assert.equal((await b.get({id})).path,'新.md');
    assert.equal(await b.document(record),edited);
    assert.equal((await b.get(big)).body,body);
  } finally {await b.close();}
});

test('a pending decision with damaged metadata cannot be consumed by reopening',async t=>{
  const root=folder(t);
  await (await Collection.init(root,{},options)).close();
  const db=new DatabaseSync(database(root));
  try {
    db.exec("INSERT INTO pending VALUES (1,'019ba979-4d80-74cd-92a2-3968703be986','{}','bad')");
    for(const backend of ['standalone','native','wasm']){
      await assert.rejects(Collection.open(root,{backend}),{code:'store'});
      assert.equal(db.prepare('SELECT checksum FROM pending').get().checksum,'bad');
      assert.equal(fs.existsSync(metadata(root)),false);
    }
  } finally {db.close();}
});
