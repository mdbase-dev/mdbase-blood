import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join,resolve} from 'node:path';
import {Collection,MdbaseError} from 'mdbase-blood/local';
import {Collection as Wire} from 'mdbase-blood/local-adapter';

const folder=t=>{
  const root=fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','local-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
};
const problem=code=>error=>error instanceof MdbaseError && error.name==='MdbaseError' && error.code===code;
const file=(dir,name)=>fs.readFileSync(join(dir,name),'utf8');
const start=(root,backend)=>Collection.init(root,{name:'Notes',timezone:'UTC'},{backend});

const localBackends=process.env.MDBASE_TEST_STANDALONE?['standalone']:['native','wasm'];
for(const backend of localBackends) {
  const other=backend==='native'?'wasm':'native';
  test(backend+' outside files are never mistaken for missing data or permission to overwrite',async t=>{
    const root=folder(t),first=await start(root,backend);
    t.after(()=>first.close());
    const a=await first.create({path:'Record.md',body:'mine'});
    const large='Ä'.repeat(524289),broken=Buffer.of(255,254,22,0);
    const big=await first.create({path:'API.md',body:large});
    fs.writeFileSync(join(root,'Record.md'),broken);
    fs.writeFileSync(join(root,'Text.md'),large);
    fs.writeFileSync(join(root,'NUL.md'),'unsupported');
    fs.writeFileSync(join(root,'API.md'),'Ö'.repeat(524289));
    const p=join(root,'Free.md');
    fs.writeFileSync(p,'visible');
    await first.rescan();
    const skipped=[
      {path:'API.md',reason:'oversized'},
      {path:'NUL.md',reason:'reserved_name'},
      {path:'Record.md',reason:'invalid_utf8'},
      {path:'Text.md',reason:'oversized'},
    ];
    assert.deepEqual((await first.scanReport()).skipped,skipped);
    const {cursor}=await first.changes();
    await first.rescan();
    assert.deepEqual((await first.changes(cursor)).changes,[]);
    await first.close();
    const next=await Collection.open(root,{backend:other});
    t.after(()=>next.close());
    assert.deepEqual((await next.scanReport()).skipped,skipped);
    assert.equal((await next.get(a)).body,'mine');
    assert.equal((await next.get(big)).body,large);
    assert.equal(await next.get('Text.md'),null);
    assert.equal(await next.get('NUL.md'),null);
    await assert.rejects(next.update(a,{body:'replace'}),problem('conflict'));
    await assert.rejects(next.delete(big),problem('conflict'));
    await assert.rejects(next.create({path:'Text.md'}),problem('conflict'));
    await assert.rejects(next.batch([{op:'update',target:'Free.md',body:'bad'},
      {op:'rename',target:a,to:'Moved.md'}]),problem('conflict'));
    assert.deepEqual(fs.readFileSync(join(root,'Record.md')),broken);
    assert.equal(file(root,'Text.md'),large);
    assert.equal(file(root,'API.md'),'Ö'.repeat(524289));
    assert.equal(file(root,'Free.md'),'visible');
    await next.update('Free.md',{body:'editable'});
    assert.equal(file(root,'Free.md'),'editable');
    fs.writeFileSync(join(root,'Record.md'),'fixed');
    fs.writeFileSync(join(root,'API.md'),large);
    fs.writeFileSync(join(root,'Text.md'),'shortened');
    fs.unlinkSync(join(root,'NUL.md'));
    await next.rescan();
    assert.equal((await next.get(a)).body,'fixed');
    assert.equal((await next.get('Text.md')).body,'shortened');
    assert.equal((await next.scanReport()).skipped,undefined);
    await next.update(big,{body:'new'});
    assert.equal(file(root,'API.md'),'new');
  });

  test(backend+' unreadable catalog resources freeze the accepted view until the complete scan works',async t=>{
    const root=folder(t),c=await start(root,backend);
    t.after(()=>c.close());
    const file=join(root,'mdbase.yaml'),valid=fs.readFileSync(file);
    fs.writeFileSync(file,Buffer.of(255,254));
    fs.writeFileSync(join(root,'Another.md'),'outside');
    await c.rescan();
    assert.equal(await c.get('Another.md'),null);
    const report=await c.scanReport();
    assert.equal(report.accepted,false);
    assert.deepEqual(report.skipped,[{path:'mdbase.yaml',reason:'invalid_utf8'}]);
    await c.close();
    const again=await Collection.open(root,{backend:other});
    t.after(()=>again.close());
    assert.equal(await again.get('Another.md'),null);
    fs.writeFileSync(file,valid);
    await again.rescan();
    assert.equal((await again.get('Another.md')).body,'outside');
  });

  test(backend+' fast rescans replace warmed query keys, links and revisions together',async t=>{
    const root=folder(t),c=await start(root,backend);
    t.after(()=>c.close());
    const [a,b,d]=await c.batch([
      {op:'create',path:'A.md',frontmatter:{label:'Old'},body:'[[B]]'},
      {op:'create',path:'B.md',frontmatter:{label:'Other'},body:'[[A]]'},
      {op:'create',path:'D.md',frontmatter:{label:'More'},body:''},
    ]);
    const query={where:'label == "Old"',order_by:[{field:'file.path',direction:'asc'}]};
    for(let n=0;n<2;n++) {
      assert.deepEqual((await c.query(query)).records.map(row=>row.path),['A.md']);
      assert.deepEqual((await c.links(b)).backlinks,[a.id]);
    }
    const {cursor}=await c.changes();
    const save=(path,label,body)=>fs.writeFileSync(join(root,path),'---\nlabel: '+label+'\n---\n'+body);
    save('A.temp','Renamed','[[D]]');
    fs.renameSync(join(root,'A.temp'),join(root,'A.md'));
    save('B.md','Old','[[A]]');
    await c.rescan();
    assert.deepEqual((await c.query(query)).records.map(row=>row.id),[b.id]);
    assert.deepEqual((await c.links(b)).backlinks,[]);
    assert.deepEqual((await c.links(d)).backlinks,[a.id]);
    assert.equal((await c.get(a)).body,'[[D]]');
    const after=await c.changes(cursor);
    assert.deepEqual(after.changes.map(r=>r.path).sort(),['A.md','B.md']);
    await assert.rejects(c.update(a,{body:'stale',ifRevision:a.revision}),problem('conflict'));
    fs.utimesSync(join(root,'A.md'),new Date(),new Date(1000));
    await c.rescan();
    assert.deepEqual((await c.changes(after.cursor)).changes,[]);
    const current=await c.get(a);
    await c.update(a,{set:{flag:true},ifRevision:current.revision});
    assert.equal((await c.get(a)).body,'[[D]]');
    const state=async handle=>Promise.all([handle.query(query),handle.get(a),handle.links(d)]);
    const saved=await state(c);
    await c.close();
    const next=await Collection.open(root,{backend:other});
    t.after(()=>next.close());
    assert.deepEqual(await state(next),saved);
  });

  test(backend+' full lifecycle, catalog, conditional writes, aliases, disposal and reopen',async t=>{
    const root=folder(t);
    await assert.rejects(Collection.open(root,{backend}),problem('not_a_collection'));
    const c=await start(root,backend);
    t.after(()=>c.close());
    assert.equal(c.root,resolve(root));
    assert.match(file(root,'mdbase.yaml'),/name: "Notes"/);
    await assert.rejects(Collection.open(root,{backend:other,takeOver:true}),problem('already_hosted'));
    const cursor=(await c.changes()).cursor;
    const [a,b]=await c.batch([
      {op:'create',path:'A.md',frontmatter:{n:42,tags:['old']},body:'alpha\n'},
      {op:'create',path:'B.md',frontmatter:{n:33},body:'beta [[A]]\n'},
    ]);
    assert.match(a.revision,/^sha256:[0-9a-f]{64}$/);
    assert.match(a.id,/^[0-9a-f]{8}-.{4}-7.{3}-[89ab].{3}-.{12}$/);
    assert.deepEqual((await c.changes(cursor)).changes,[
      {id:a.id,path:'A.md',kind:'put'},{id:b.id,path:'B.md',kind:'put'},
    ].sort((l,r)=>l.id.localeCompare(r.id)));
    assert.equal(await c.document(a),file(root,'A.md'));
    assert.equal((await c.get({id:b.id})).body,'beta [[A]]\n');
    assert.deepEqual((await c.links(a)).backlinks,[b.id]);
    assert.deepEqual((await c.links(b)).outgoing,[{target:'A',resolved:a.id}]);
    const page=await c.query({where:'n > 10',include_body:true,order_by:[{field:'n',direction:'asc'}]});
    assert.deepEqual(page.records,[b,a]);
    assert.equal(page.complete,true);
    assert.equal((await c.query({where:'n == 33'})).records[0].body,null);
    await assert.rejects(c.query({where:'n <'}),problem('invalid_query'));
    const changed=await c.update(a,{set:{n:11},add:{tags:['new']},remove:{tags:['old']},ifRevision:a.revision});
    assert.deepEqual(changed.frontmatter,{n:11,tags:['new']});
    await assert.rejects(c.rename(a,'X.md',{ifRevision:a.revision}),problem('conflict'));
    const moved=await c.rename(changed,'C.md',{ifRevision:changed.revision});
    assert.equal(moved.id,a.id);
    assert.equal((await c.get('A.md')).path,'C.md');
    assert.equal(file(root,'B.md').endsWith('beta [[C]]\n'),true);
    const before=await c.changes();
    const immutable=await c.document(changed);
    await assert.rejects(c.batch([
      {op:'replace',target:a,document:'dirty\n'},
      {op:'create',path:'B.md',body:'duplicate'},
    ]),MdbaseError);
    assert.equal(await c.document('C.md'),immutable);
    assert.equal(file(root,'C.md'),immutable);
    assert.deepEqual((await c.changes(before.cursor)).changes,[]);
    assert.deepEqual(await c.validateOne(a),[]);
    assert.deepEqual(await c.validate(),[]);
    assert.deepEqual(await c.types(),[]);
    assert.equal((await c.catalog()).spec_version,'0.3.0');
    assert.deepEqual(await c.status(),{pending:0,holds:0,unresolved:0});
    assert.deepEqual(await c.holds(),[]);
    await assert.rejects(c.resolveHold('bad',{how:'delete'}),problem('invalid_input'));
    await c[Symbol.asyncDispose]();
    await c.close();
    await assert.rejects(c.get(a),problem('closed'));
    const next=await Collection.open(root,{backend:other});
    try {
      assert.equal((await next.get('A.md')).id,a.id);
      assert.equal((await next.changes(before.cursor)).reset,true);
      assert.equal((await next.links(a)).backlinks[0],b.id);
      const replaced=await next.replace(a,'final\n',{ifRevision:moved.revision});
      assert.equal(replaced.body,'final\n');
      const cut=(await next.changes()).cursor;
      await next.delete(replaced,{ifRevision:replaced.revision});
      assert.equal(await next.get(a),null);
      assert.equal(await next.document('A.md'),null);
      assert.deepEqual((await next.changes(cut)).changes,[{id:a.id,path:'C.md',kind:'remove'}]);
      assert.equal(fs.existsSync(join(root,'C.md')),false);
    } finally { await next.close(); }
  });

  test(backend+' worker orders concurrent calls and drains work before close',async t=>{
    const root=folder(t),c=await start(root,backend);
    const tasks=[c.create({path:'One.md',body:'first\n'}),c.get('One.md'),
      c.update('One.md',{body:'second\n'}),c.document('One.md'),c.close(),c.close()];
    const denied=assert.rejects(c.query(),problem('closed'));
    const [first,read,,doc]=await Promise.all(tasks);
    await denied;
    assert.deepEqual(read,first);
    assert.equal(doc,file(root,'One.md'));
    assert.ok(doc.endsWith('second\n'));
    const next=await Collection.open(root,{backend:other});
    try { assert.equal((await next.get(first)).body,'second\n'); }
    finally { await next.close(); }
  });

  test(backend+' rechecks dependencies on disk and reconciles outside edits and moves',async t=>{
    const root=folder(t),c=await start(root,backend);
    try {
      const a=await c.create({path:'A.md',body:'A\n'});
      const b=await c.create({path:'B.md',body:'B\n'});
      const cursor=(await c.changes()).cursor;
      fs.writeFileSync(join(root,'B.md'),'outside\n');
      await assert.rejects(c.replace(a,'attempt'),problem('conflict'));
      assert.equal(file(root,a.path),'A\n');
      assert.equal((await c.get(b)).body,'outside\n');
      assert.deepEqual((await c.changes(cursor)).changes,[{id:b.id,kind:'put',path:b.path}]);
      fs.renameSync(join(root,'A.md'),join(root,'Elsewhere.md'));
      fs.writeFileSync(join(root,'Elsewhere.md'),'new\n');
      await c.rescan();
      assert.equal((await c.get(a)).path,'Elsewhere.md');
      assert.equal((await c.get('A.md')).id,a.id);
      assert.equal((await c.get(a)).body,'new\n');
      fs.renameSync(join(root,'Elsewhere.md'),join(root,'.pending'));
      await c.rescan();
      assert.equal((await c.get(a)).body,'new\n');
      assert.equal(await c.settle(0),false);
      await assert.rejects(c.delete(a),problem('conflict'));
      fs.renameSync(join(root,'.pending'),join(root,'Back.md'));
      await c.rescan();
      assert.equal((await c.get(a)).path,'Back.md');
      assert.equal(await c.settle(0),true);
    } finally { await c.close(); }
  });

  test(backend+' preserves wide integers and explicit path targets across rescans',async t=>{
    const root=folder(t),c=await start(root,backend);
    try {
      const value=9223372036854775806n;
      const r=await c.create({path:'Unicode/題.md',frontmatter:{wide:value}});
      assert.equal(r.frontmatter.wide,value);
      await c.rescan();
      assert.equal((await c.get({path:r.path})).frontmatter.wide,value);
      assert.match(file(root,r.path),/9223372036854775806/);
    } finally { await c.close(); }
  });
}

test('state directories are bound to one folder, with no redirects through symlinks',async t=>{
  const top=folder(t),a=join(top,'A'),b=join(top,'B'),stateDir=join(top,'cache','private');
  const create=async root=>Collection.init(root,{},{stateDir});
  const c=await create(a);
  const original=await c.create({path:'One.md',body:'one\n'});
  await c.close();
  const path=join(stateDir,'blood-v1.sqlite');
  fs.chmodSync(path,0o644);
  await assert.rejects(create(b),problem('store'));
  assert.equal(fs.statSync(path).mode&0o777,0o644);
  const reopen=await Collection.open(a,{stateDir});
  try {
    assert.equal((await reopen.get('One.md')).id,original.id);
    assert.equal(fs.statSync(path).mode&0o777,0o600);
  }
  finally { await reopen.close(); }
  fs.symlinkSync(stateDir,join(top,'link'));
  await assert.rejects(Collection.open(a,{stateDir:join(top,'link','child')}),problem('invalid_path'));
  assert.equal(fs.existsSync(join(stateDir,'child')),false);
});

test('wire transport attaches only once, rejects malformed JSON and keeps serving',async t=>{
  const root=folder(t);
  const token=JSON.parse(await Wire.init(root,'{}','{}')).__channel;
  const a=Wire.attach(token),b=Wire.attach(token);
  try {
    assert.equal(JSON.parse(await b.call('status','{}')).error.code,'closed');
    assert.equal(JSON.parse(await a.call('status','{')).error.code,'invalid_json');
    assert.equal(JSON.parse(await a.call('root','{}')).ok,resolve(root));
    assert.equal(JSON.parse(await a.call('unknown','{}')).error.code,'unknown_op');
  } finally { await a.close(); }
});

for(const backend of localBackends) {
  const other=backend==='native'?'wasm':'native';
  test(backend+' rejects a whole outside batch, preserves the accepted view, and admits it on repair',async t=>{
    const root=folder(t),type='_mdbase/types/task.md';
    const schema=fs.readFileSync('examples/tasks/_types/task.md','utf8');
    const put=(path,text)=>fs.writeFileSync(join(root,path),text);
    const original=await start(root,backend);
    let note;
    try {
      fs.mkdirSync(join(root,'_mdbase','types'));
      put(type,schema);
      await original.rescan();
      assert.deepEqual(await original.types(),['task']);
      note=await original.create({path:'A.md',body:'accepted\u0000tail\n'});
      assert.equal(note.body,'accepted\u0000tail\n');
    } finally { await original.close(); }
    put(type,'---\nname: [\n---\n');
    put('A.md','pending disk version\n');
    put('B.md','new\n');
    const db=join(root,'.mdbase','blood','blood-v1.sqlite');
    assert.equal(fs.statSync(db).mode&0o077,0);
    const c=await Collection.open(root,{backend:other});
    let follow;
    try {
      const refusal=await c.scanReport();
      assert.equal(refusal.accepted,false);
      assert.deepEqual(refusal.rejected,await c.validate());
      assert.deepEqual(refusal.rejected.map(r=>r.path),[type]);
      assert.equal(refusal.rejected[0].issues.at(-1).code,'invalid_type');
      assert.equal((await c.get(note)).body,note.body);
      assert.deepEqual(await c.types(),['task']);
      assert.equal(await c.get('B.md'),null);
      await assert.rejects(c.replace(note,'discard'),problem('conflict'));
      await assert.rejects(c.create({path:'B.md',body:'discard'}),problem('conflict'));
      assert.equal(file(root,'A.md'),'pending disk version\n');
      assert.equal(file(root,'B.md'),'new\n');
      assert.equal((await c.get(note)).body,note.body);
      follow=await c.create({path:'C.md',body:'safe while rejected\n'});
      assert.equal((await c.get(follow)).body,follow.body);
    } finally { await c.close(); }
    const next=await Collection.open(root,{backend});
    try {
      assert.equal((await next.get('A.md')).body,note.body);
      assert.equal((await next.get(follow)).body,'safe while rejected\n');
      const {cursor}=await next.changes();
      put(type,schema);
      await next.rescan();
      assert.deepEqual(await next.scanReport(),{accepted:true,diagnostics:[],rejected:[]});
      assert.equal((await next.get(note)).body,'pending disk version\n');
      assert.equal((await next.get('B.md')).body,'new\n');
      assert.deepEqual((await next.changes(cursor)).changes.map(e=>e.path).sort(),['A.md','B.md']);
      put('mdbase.yaml','bad: [');
      await next.rescan();
      assert.equal((await next.scanReport()).diagnostics.some(d=>d.code==='invalid_config'),true);
      assert.deepEqual(await next.types(),['task']);
    } finally { await next.close(); }
  });

  test(backend+' a broken first scan does not admit an inconsistent record set',async t=>{
    const root=folder(t);
    const put=(name,data)=>fs.writeFileSync(join(root,name),data);
    fs.mkdirSync(join(root,'_types'));
    put('mdbase.yaml','spec_version: "0.3.0"\n');
    put('_types/old.md','bad');
    put('File.md','kept\n');
    const c=await Collection.open(root,{backend});
    try {
      assert.equal((await c.scanReport()).accepted,false);
      assert.equal((await c.catalog()).spec_version,null);
      assert.deepEqual((await c.query()).records,[]);
      assert.equal((await c.validate())[0].path,'_types/old.md');
      fs.unlinkSync(join(root,'_types/old.md'));
      await c.rescan();
      assert.equal((await c.get('File.md')).body,'kept\n');
    } finally { await c.close(); }
  });
}

for(const backend of localBackends) {
  const other=backend==='native'?'wasm':'native';
  test(backend+' never reuses a resolved hold time when the wall clock moves back',async t=>{
    const {DatabaseSync}=await import('node:sqlite');
    const root=folder(t),path='clock.md',dest=join(root,path);
    const future=253402214400000;
    const c=await start(root,backend);
    try {
      const a=await c.create({path,body:'base\n'});
      fs.writeFileSync(dest,'outside\n');
      await c.replace(a,'accepted\n',{ifRevision:a.revision});
    }finally{await c.close()}
    const db=new DatabaseSync(join(root,'.mdbase','blood','blood-v1.sqlite'));
    try{db.prepare('UPDATE file_holds SET since=?').run(future)}finally{db.close()}
    const next=await Collection.open(root,{backend});
    try {
      const [first]=await next.holds();
      assert.equal(first.since,future);
      await next.resolveHold(first.id,{how:'keep_mine'});
      const a=await next.get(path);
      fs.writeFileSync(dest,'again\n');
      await next.replace(a,'replacement\n',{ifRevision:a.revision});
      assert.deepEqual(await next.holds(),[{...first,since:future+1}]);
    }finally{await next.close()}
  });

  test(backend+' all five hold resolutions preserve both sides through a restart',async t=>{
    const root=folder(t);
    for(const how of ['keep_mine','take_theirs','use','delete','keep_both']){
      const path=how+'.md',dest=join(root,path);
      const c=await start(root,backend);
      let inside,entry;
      try {
        const r=await c.create({path,body:'base\n'});
        fs.writeFileSync(dest,'outside\n');
        inside=await c.replace(r,'inside\n',{ifRevision:r.revision});
        assert.equal(inside.body,'inside\n');
        assert.equal(file(root,path),'outside\n');
        await c.rescan();
        [entry]=await c.holds();
        assert.deepEqual(entry,{id:r.id,path,reason:'unknownprovenance',since:entry.since});
        assert.ok(Number.isSafeInteger(entry.since));
        assert.deepEqual(await c.status(),{pending:0,holds:1,unresolved:0});
      } finally { await c.close(); }
      const next=await Collection.open(root,{backend:other});
      try {
        assert.deepEqual(await next.holds(),[entry]);
        const record=await next.get(inside);
        assert.deepEqual(record,inside);
        await next.replace(inside,'inside 2\n',{ifRevision:inside.revision});
        assert.equal(file(root,path),'outside\n');
        fs.writeFileSync(dest,'outside 2\n');
        await next.rescan();
        assert.equal((await next.get(path)).body,'inside 2\n');
        assert.deepEqual(await next.holds(),[entry]);
        await assert.rejects(next.resolveHold(inside.id,{how:'use'}),problem('invalid_input'));
        await next.resolveHold(inside.id,how==='use'?{how,text:'manual\n'}:{how});
        assert.deepEqual(await next.holds(),[]);
        await assert.rejects(next.resolveHold(inside.id,{how:'delete'}),problem('not_found'));
        const expected=how==='delete'?null:how==='keep_mine'?'outside 2\n':how==='use'?'manual\n':'inside 2\n';
        assert.equal(await next.document(path),expected);
        if(expected===null)assert.equal(fs.existsSync(dest),false);
        else {
          assert.equal(file(root,path),expected);
          assert.equal((await next.get(path)).id,inside.id);
        }
        if(how==='keep_both') {
          const [copy]=fs.readdirSync(root).filter(p=>p.includes('(conflict '));
          assert.match(copy,/^keep_both \(conflict [0-9a-f]{8} \d{4}-\d\d-\d\d\)\.md$/);
          assert.equal(file(root,copy),'outside 2\n');
          assert.notEqual((await next.get(copy)).id,inside.id);
        }
      } finally { await next.close(); }
    }
  });

  test(backend+' hold resolution refuses unobserved changes or two different destinations',async t=>{
    const root=folder(t),c=await start(root,backend);
    try {
      const r=await c.create({path:'A.md',body:'base\n'});
      fs.writeFileSync(join(root,r.path),'outside\n');
      await c.update(r,{body:'inside\n'});
      fs.writeFileSync(join(root,r.path),'further change\n');
      await assert.rejects(c.resolveHold(r.id,{how:'take_theirs'}),problem('conflict'));
      assert.equal(file(root,r.path),'further change\n');
      assert.equal((await c.get(r)).body,'inside\n');
      await assert.rejects(c.rename(r,'B.md'),problem('conflict'));
      assert.equal(fs.existsSync(join(root,'B.md')),false);
      await c.resolveHold(r.id,{how:'keep_mine'});
      assert.equal((await c.get(r)).body,'further change\n');
      fs.writeFileSync(join(root,r.path),'new outside\n');
      await assert.rejects(c.batch([{op:'create',path:'New.md',body:'before\n'},
        {op:'replace',target:r,document:'after\n'}]),problem('conflict'));
      assert.equal(file(root,r.path),'new outside\n');
      assert.equal(fs.existsSync(join(root,'New.md')),false);
      assert.deepEqual(await c.holds(),[]);
    } finally { await c.close(); }
  });
}

test('reject unknown write checks before opening a folder',async t=>{
  await assert.rejects(Collection.init(folder(t),{timezone:'UTC'},{writeCheck:'quick'}),problem('invalid_input'));
});

for(const backend of localBackends) {
  test(backend+' editor saves use the observed view for untouched records and rescan all structural changes',async t=>{
    const root=folder(t),db=await Collection.init(root,{timezone:'UTC'},{backend,writeCheck:'targets'});
    t.after(()=>db.close());
    const a=await db.create({path:'Notes/A.md',body:'first'});
    const b=await db.create({path:'Notes/B.md',body:'second'});
    fs.writeFileSync(join(root,'Notes/B.md'),'outside B');
    await db.update(a,{body:'A1'});
    assert.equal((await db.get(b)).body,'second');
    assert.equal(file(root,'Notes/B.md'),'outside B');
    await db.rescan();
    assert.equal((await db.get(b)).body,'outside B');
    const rel='Notes/C.md';
    fs.writeFileSync(join(root,rel),'added');
    await db.replace(a,'A2');
    await assert.rejects(db.create({path:'D.md'}),problem('conflict'));
    assert.equal((await db.get(rel)).body,'added');
    assert.equal(await db.get('D.md'),null);
    fs.writeFileSync(join(root,rel),'edited');
    await assert.rejects(db.rename(a,'D.md'),problem('conflict'));
    fs.writeFileSync(join(root,rel),'other');
    await assert.rejects(db.delete(a),problem('conflict'));
    fs.writeFileSync(join(root,'Notes/B.md'),'same path');
    await assert.rejects(db.batch([{op:'update',target:a,body:'oops'},
      {op:'replace',target:b,document:'oops'}]),problem('conflict'));
    assert.equal(file(root,'Notes/B.md'),'same path');
    assert.equal(file(root,'Notes/A.md'),'A2');
    assert.deepEqual(await db.holds(),[]);
    fs.writeFileSync(join(root,'Notes/A.md'),'outside A');
    await db.update(a,{body:'edited A'});
    assert.equal((await db.get(a)).body,'edited A');
    assert.equal(file(root,'Notes/A.md'),'outside A');
    assert.equal((await db.holds()).length,1);
  });
  test(backend+' editor mode checks config, type definitions and nested collection boundaries',async t=>{
    const root=folder(t),db=await Collection.init(root,{timezone:'UTC'},{backend,writeCheck:'targets'});
    t.after(()=>db.close());
    const a=await db.create({path:'Notes/A.md',body:'one'});
    fs.mkdirSync(join(root,'_mdbase/types'),{recursive:true});
    fs.copyFileSync('examples/tasks/_types/task.md',join(root,'_mdbase/types/task.md'));
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    assert.deepEqual(await db.types(),['task']);
    for(const path of ['mdbase.yaml','_mdbase/types/task.md']){
      fs.appendFileSync(join(root,path),'\n');
      await assert.rejects(db.update(a,{body:'not saved'}),problem('conflict'));
      assert.equal(file(root,'Notes/A.md'),'one');
    }
    fs.writeFileSync(join(root,'Notes/mdbase.yaml'),'spec_version: "0.3.0"\n');
    await assert.rejects(db.update(a,{body:'not saved'}),problem('conflict'));
    assert.equal(file(root,'Notes/A.md'),'one');
    assert.deepEqual(await db.holds(),[]);
  });
}
