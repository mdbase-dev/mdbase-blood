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
test('standalone thread budgets are per child and never change the parent', async t=>{
  const parent=process.env.BLOOD_THREADS;
  const root=folder(t);
  for(const threads of [3,0,'4',null]) {
    await assert.rejects(Collection.init(root,{}, {...options,threads}),{code:'invalid_input'});
  }
  for(const backend of ['native','wasm']) {
    await assert.rejects(Collection.init(root,{}, {backend,threads:2}),{code:'invalid_input'});
  }
  for(const threads of [2,1,4]) {
    const db=threads===2?await Collection.init(root,{}, {...options,threads})
      :await Collection.open(root,{...options,threads});
    try {
      assert.equal((await db.query()).records[0].path,'_mdbase/README.md');
      assert.equal(process.env.BLOOD_THREADS,parent);
    } finally { await db.close(); }
  }
});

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

test('rescan covers simultaneous outside edits, same-byte file replacement, boundaries and paged changes',async t=>{
  const root=folder(t);
  const put=(file,text)=>fs.writeFileSync(join(root,file),text);
  const names=Array.from({length:1001},(_,i)=>'Doc'+String(i).padStart(4,'0')+'.md');
  const note=(i,text)=>'---\nseq: '+i+'\ntitle: '+text+'\n---\n'+text+'\n';
  const replace=(name,data)=>{
    put('.tmp',data);
    fs.renameSync(join(root,'.tmp'),join(root,name));
  };
  await (await Collection.init(root,{timezone:'UTC'},options)).close();
  for(const [i,name] of names.entries()) put(name,note(i,'first'));
  fs.mkdirSync(join(root,'child'));
  put('child/mdbase.yaml','spec_version: "0.3.0"\n');
  put('child/Private.md','in another collection');
  const db=await Collection.open(root,options);
  t.after(()=>db.close());
  const initial=await db.get(names[0]),last=await db.get(names.at(-1));
  const {cursor}=await db.changes();
  replace(names[0],note(0,'first'));
  await db.rescan();
  assert.deepEqual((await db.changes(cursor)).changes,[]);
  assert.equal((await db.get(names[0])).id,initial.id);
  const ready='changed\n';
  const q={where:'title == "second"',order_by:[{field:'seq',direction:'desc'}],limit:2};
  assert.deepEqual((await db.query(q)).records,[]);
  put(names[0],note(0,'second')+'[[Doc1000]]');
  replace(names[1000],note(1000,'second')+ready);
  await db.rescan();
  assert.deepEqual((await db.query(q)).records.map(r=>r.id),[last.id,initial.id]);
  assert.deepEqual((await db.links(last)).backlinks,[initial.id]);
  assert.equal(await db.get('child/Private.md'),null);
  const edit=await db.changes(cursor);
  assert.deepEqual(edit.changes.map(c=>c.path).sort(),[names[0],names.at(-1)]);
  for(let i=0;i<1000;i++)put(names[i],note(i,'third'));
  await db.rescan();
  const thousand=await db.changes(edit.cursor);
  assert.equal(thousand.changes.length,1000);
  assert.equal(thousand.reset,false);
  assert.deepEqual((await db.query(q)).records.map(r=>r.id),[last.id]);
  assert.deepEqual((await db.links(last)).backlinks,[]);
  for(const [i,name] of names.entries())put(name,note(i,'fourth'));
  await db.rescan();
  const page1=await db.changes(thousand.cursor);
  const page2=await db.changes(page1.cursor);
  assert.deepEqual([page1.changes.length,page2.changes.length],[1000,1]);
  assert.deepEqual(page1.changes.concat(page2.changes).map(c=>c.path).sort(),names);
  assert.deepEqual((await db.changes(page2.cursor)).changes,[]);
  fs.unlinkSync(join(root,'child/mdbase.yaml'));
  await db.rescan();
  assert.equal((await db.get('child/Private.md')).body,'in another collection');
  const first=await db.get(initial);
  assert.equal(first.frontmatter.title,'fourth');
  await db.close();
  const other=await Collection.open(root,{backend:'wasm'});
  try {
    assert.equal((await other.get(names[0])).id,initial.id);
    assert.equal((await other.get(last)).frontmatter.title,'fourth');
  } finally { await other.close(); }
});

test('an observation whose SQLite transaction failed cannot expose a speculative version',async t=>{
  const root=folder(t);
  const old=await Collection.init(root,{},options);
  t.after(()=>old.close());
  const record=await old.create({path:'R.md',body:'accepted'});
  const sql=new DatabaseSync(database(root));
  try {
    sql.exec("CREATE TRIGGER stop BEFORE INSERT ON accepted BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    fs.writeFileSync(join(root,'R.md'),'edited');
    await assert.rejects(old.rescan(),{code:'store'});
    sql.exec('DROP TRIGGER stop');
    await assert.rejects(old.get(record),{code:'store'});
    await assert.rejects(old.replace(record,'unsafe'),{code:'store'});
    assert.equal(sql.prepare('SELECT revision FROM records WHERE id=?').get(record.id).revision,record.revision);
    assert.equal(fs.readFileSync(join(root,'R.md'),'utf8'),'edited');
    await old.close();
  } finally {sql.close();}
  const reopened=await Collection.open(root,options);
  try { assert.equal((await reopened.get(record)).body,'edited'); }
  finally { await reopened.close(); }
});

test('large-folder reopen verifies bytes, identities, cache times, resources and alias ownership',async t=>{
  const root=folder(t);
  const name=i=>'Note'+String(i).padStart(3,'0')+'.md';
  const path=i=>join(root,name(i));
  const original=i=>'Initial '+i+'\n';
  await (await Collection.init(root,{timezone:'UTC'},options)).close();
  const fixed=new Date(1720000000000);
  const setTime=(i,at=fixed)=>fs.utimesSync(path(i),at,at);
  for(let i=0;i<160;i++){
    fs.writeFileSync(path(i),original(i));
    setTime(i);
  }
  const open=()=>assert.ok(run(root,'root').ok);
  const inspect=fn=>{
    const db=new DatabaseSync(database(root));
    try{return fn(db)}finally{db.close()}
  };
  const state=i=>inspect(db=>db.prepare(
    'SELECT r.id,r.file_id,r.revision,a.modified,a.digest,a.content FROM records r LEFT JOIN accepted a ON a.path=r.path WHERE r.path=?'
  ).get(name(i)));
  open();
  const start=[0,1,2,3,4].map(state);
  open();
  assert.deepEqual(start,[0,1,2,3,4].map(state));

  fs.writeFileSync(path(0),'Changed 0\n');
  setTime(0);
  open();
  const edited=state(0);
  assert.equal(edited.id,start[0].id);
  assert.equal(edited.modified,start[0].modified);
  assert.notEqual(edited.revision,start[0].revision);
  assert.equal(edited.revision,'sha256:'+edited.digest);
  assert.equal(Buffer.from(edited.content).toString(),'Changed 0\n');

  fs.writeFileSync(join(root,'swap'),original(1));
  fs.renameSync(join(root,'swap'),path(1));
  setTime(1);
  open();
  const replaced=state(1);
  assert.equal(replaced.id,start[1].id);
  assert.equal(replaced.revision,start[1].revision);
  assert.equal(replaced.modified,start[1].modified);
  assert.notEqual(replaced.file_id,start[1].file_id);

  const later=new Date(+fixed+3600000);
  setTime(2,later);
  open();
  assert.equal(state(2).modified,+later);
  assert.equal(state(2).revision,start[2].revision);
  inspect(db=>db.prepare("UPDATE accepted SET digest='bad' WHERE path=?").run(name(3)));
  open();
  assert.deepEqual(state(3),start[3]);
  inspect(db=>db.prepare('DELETE FROM accepted WHERE path=?').run(name(4)));
  open();
  assert.deepEqual(state(4),start[4]);

  // A stale alias that now names a live record must disappear even if
  // every file on disk still matches the previous snapshot.
  inspect(db=>db.prepare('INSERT INTO aliases(name,id) VALUES(?,?)').run(name(0).toLowerCase(),start[1].id));
  open();
  assert.equal(inspect(db=>db.prepare('SELECT count(*) AS n FROM aliases').get().n),0);
  const config=join(root,'mdbase.yaml');
  const text=fs.readFileSync(config,'utf8')+'# observed definition\n';
  fs.writeFileSync(config,text);
  open();
  assert.equal(Buffer.from(inspect(db=>db.prepare("SELECT content FROM accepted WHERE path='mdbase.yaml'").get().content)).toString(),text);

  const reopenEvents=async()=>{
    const db=await Collection.open(root,options);
    try{
      const {cursor}=await db.changes();
      const page=await db.changes(cursor.split(':')[0]+':0');
      assert.equal(page.reset,false);
      return page.changes.map(({id,path,kind})=>({id,path,kind})).sort((a,b)=>a.path.localeCompare(b.path));
    }finally{await db.close()}
  };
  // Simultaneously change content, metadata, an alias and a definition.
  // The opening feed reports only the two actual document changes.
  const before=[5,6,7,8,9].map(state);
  for(const i of [5,8]){
    fs.writeFileSync(path(i),'Changed '+i+'\n');
    setTime(i,i===5?fixed:later);
  }
  fs.writeFileSync(join(root,'swap'),original(6));
  fs.renameSync(join(root,'swap'),path(6));
  setTime(6);
  setTime(7,later);
  const updated=text+'# fresh config\n';
  fs.writeFileSync(config,updated);
  inspect(db=>{
    db.prepare("UPDATE accepted SET digest='bad' WHERE path=?").run(name(5));
    db.prepare('DELETE FROM accepted WHERE path=?').run(name(9));
    db.prepare('INSERT INTO aliases(name,id) VALUES(?,?)').run(name(5).toLowerCase(),before[1].id);
  });
  assert.deepEqual(await reopenEvents(),[5,8].map(i=>({id:before[i-5].id,path:name(i),kind:'put'})));
  for(const i of [5,6,7,8,9]){
    const saved=state(i);
    assert.equal(saved.id,before[i-5].id);
    assert.equal(saved.revision,'sha256:'+saved.digest);
    assert.equal(saved.modified,i===7||i===8?+later:+fixed);
    assert.equal(Buffer.from(saved.content).toString(),fs.readFileSync(path(i),'utf8'));
  }
  assert.notEqual(state(6).file_id,before[1].file_id);
  assert.equal(inspect(db=>db.prepare('SELECT count(*) AS n FROM aliases').get().n),0);
  assert.equal(Buffer.from(inspect(db=>db.prepare("SELECT content FROM accepted WHERE path='mdbase.yaml'").get().content)).toString(),updated);
  assert.deepEqual(await reopenEvents(),[]);

  // A rename or a deletion and addition with equal record counts must
  // return to identity matching and find the removed cache entries.
  const old=state(10);
  fs.renameSync(path(10),path(160));
  open();
  assert.equal(state(160).id,old.id);
  assert.equal(state(10),undefined);
  assert.equal(inspect(db=>db.prepare('SELECT count(*) AS n FROM accepted WHERE path=?').get(name(10)).n),0);
  fs.writeFileSync(path(161),'Brand new record\n');
  fs.unlinkSync(path(11));
  open();
  assert.equal(state(11),undefined);
  assert.equal(Buffer.from(state(161).content).toString(),'Brand new record\n');

  // Refusing a different catalog must restore the most recently admitted
  // bytes, including the edit whose timestamp was deliberately restored.
  fs.writeFileSync(config,'bad: [\n');
  fs.writeFileSync(path(0),'Another 0\n');
  setTime(0);
  const db=await Collection.open(root,options);
  try{
    const row=await db.get(name(0));
    assert.equal(row.id,edited.id);
    assert.equal(row.body,'Changed 0\n');
  }finally{await db.close()}
  assert.equal(fs.readFileSync(path(0),'utf8'),'Another 0\n');
});
