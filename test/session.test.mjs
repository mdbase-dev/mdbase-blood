import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {openNativeSession, wasmSessions, plan, nativeEngine} from '../lib/node.mjs';
import {instantiate,reserveSessionPages} from '../lib/wasm.mjs';
import {sessionFactory,initialHistory,folderColumns} from '../lib/session.mjs';

const binary = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const wasm = readFileSync(binary + '.wasm');
const open = {native:(files,opts) => openNativeSession(files,{...opts,executable:binary}), wasm:await wasmSessions(wasm)};
const files = {
  'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n',
  '_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8'),
  'A.md':'---\ntype: task\ntitle: A\nstatus: open\n---\n💐 [[B]]',
  'B.md':'---\ntype: task\ntitle: B\nstatus: done\n---\nBack to [[A]]',
  'other.txt':'Ordinary bytes.\n',
  'archive.json':'{}'
};
const opts = {now:()=> '2026-01-01T00:00:00Z', seed:()=> '00'.repeat(32)};

for (const [name, create] of Object.entries(open)) {
  test(name + ' repeated indexed edits restore layout from the current bytes',async t=>{
    const raw="\ufeff---\r\n# heading\r\ntitle:   'One'    # in place\r\npriority: 3 # manual\r\ncolors: [red, blue]\r\n---\r\n\r\n本文 💐\r\n";
    const db=await create({'n.md':raw},opts);
    t.after(()=>db.close());
    const update=patch=>db.run({op:'update',path:'n.md',patch});
    const first=raw.replace("'One'","'Two''s'");
    assert.deepEqual((await update({title:"Two's"})).changes,{'n.md':first});
    assert.deepEqual((await update({priority:2})).changes,{'n.md':first.replace('3 #','2 #')});
    const next=raw.replace("'One'",'"Quoted"').replace('# in place','# external');
    assert.ok((await db.sync({'n.md':next})).valid);
    const desired=next.replace('"Quoted"','"Retitled"');
    assert.deepEqual((await update({title:'Retitled'})).changes,{'n.md':desired});
    assert.deepEqual(await db.snapshot(),{'n.md':desired});
    assert.deepEqual((await db.read('n.md')).frontmatter,{title:'Retitled',priority:3,colors:['red','blue']});
  });

  test(name + ' session plans, version checks and atomic writes', async t => {
    const db = await create(files, opts);
    t.after(() => db.close());
    assert.equal(db.version,1);
    assert.equal(db.catalog.records,2);
    assert.deepEqual(await db.snapshot(),files);
    const edit = {op:'update',path:'A.md',patch:{priority:1}};
    const before = await db.read('A.md');
    assert.equal(before.effective_frontmatter.priority,3);
    const preview = await db.plan([edit,{op:'read',path:'A.md'}]);
    assert.equal(preview.results[1].effective_frontmatter.priority,1);
    assert.deepEqual(await db.snapshot(),files);
    const invalid = await db.run([edit,{op:'update',path:'B.md',patch:{title:'A'}}]);
    assert.equal(invalid.valid,false);
    assert.deepEqual(invalid.results[1].error,{code:'duplicate_value',details:{reason:'duplicate_value',paths:['A.md']}});
    assert.equal(invalid.results[1].issues[0].field,'title');
    assert.deepEqual(await db.snapshot(),files);
    assert.equal(db.version,1);
    const [committed,stale] = await Promise.all([db.run(edit,{ifVersion:db.version}),db.run(edit,{ifVersion:db.version})]);
    assert.equal(committed.valid,true);
    assert.deepEqual(committed.changes,preview.changes);
    assert.equal(stale.error.code,'concurrent_modification');
    assert.equal(db.version,2);
    assert.equal((await db.read('A.md')).effective_frontmatter.priority,1);
    assert.deepEqual((await db.query({where:'priority == 1'})).paths,['A.md']);
    const old = await db.snapshot();
    const bad = await db.sync({'mdbase.yaml':'spec_version: "0.1"\n'});
    assert.equal(bad.valid,false);
    assert.deepEqual(await db.snapshot(),old);
    assert.equal((await db.sync({'../outside.md':'hello'})).valid,false);
    assert.equal((await db.sync({'test.md':42})).valid,false);
    assert.equal(db.version,2);
    const synced = await db.sync({'C.md':old['A.md'],'A.md':null,'other.txt':'new'}, {ifVersion:2});
    assert.equal(synced.version,3);
    assert.equal(synced.catalog.records,2);
    assert.deepEqual((await db.query({where:'priority == 1'})).paths,['C.md']);
    assert.equal((await db.snapshot())['other.txt'],'new');
    await assert.rejects(db.read('A.md'), /not_found/);
    await db.close();
    await db.close();
    await assert.rejects(db.read('C.md'),/closed/);
  });

  test(name + ' cached operations match full scans before and after invalidation', async t => {
    const db = await create(files, opts);
    t.after(() => db.close());
    const engine = nativeEngine(binary);
    for (const changes of [{},{'c.md':files['A.md'],'C.md':files['A.md'],'A.md':null},
          {'c.md':'---\ntitle: Red\n---\n[[C]]','_types/task.md':null},
          {'c.md':'---\na: [\n---','C.md':null}]) {
      assert.ok((await db.sync(changes)).valid);
      const snapshot = await db.snapshot();
      const operations = [{op:'describe'},{op:'validate_all'},{op:'query'},{op:'get_types'},
        ...Object.keys(snapshot).filter(k=>/^[^/]+\.md$/.test(k)).flatMap(path=>[{op:'read',path},{op:'validate',path}])];
      const {version,...cached} = await db.plan(operations);
      assert.equal(version, db.version);
      assert.deepEqual(cached,plan(engine,snapshot,operations,opts));
    }
  });

  test(name + ' sessions isolate state and support exact integers', async t => {
    const a = await create({}, opts);
    t.after(() => a.close());
    const b = await create({}, opts);
    t.after(() => b.close());
    const x = 9223372036854775807n;
    await a.create('x.md',{id:x});
    assert.equal((await a.read('x.md')).frontmatter.id,x);
    assert.deepEqual(await b.snapshot(),{});
    await a.close();
    await b.create('x.md',{id:1});
    assert.equal((await b.read('x.md')).frontmatter.id,1);
    await assert.rejects(create({'x.md':false}),/invalid_files/);
  });
}

test('WASM session sizing leaves small snapshots alone and handles refused growth',()=>{
  const pages=[];
  const memory={buffer:{byteLength:65536*20},grow(n){pages.push(n);throw new RangeError('limit');}};
  reserveSessionPages(memory,2047);
  assert.deepEqual(pages,[]);
  reserveSessionPages(memory,2048);
  reserveSessionPages(memory,1e7);
  assert.deepEqual(pages,[64+192-20,5120-20]);
  memory.buffer.byteLength=5120*65536;
  reserveSessionPages(memory,1e7);
  assert.equal(pages.length,2);
  memory.buffer.byteLength=65536*20;
  reserveSessionPages(memory,2047,true);
  reserveSessionPages(memory,2048,true);
  reserveSessionPages(memory,1e7,true);
  assert.deepEqual(pages.slice(2),[64+320-20,5120-20]);
});

test('folder history can reserve enough space for a second index without changing plain opens',async()=>{
  const files=Object.fromEntries(Array.from({length:2048},(_,i)=>['n/'+i+'.md','# Note']));
  for(const folder of [false,true]){
    const runtime=await instantiate(wasm);
    const create=sessionFactory(runtime);
    const opened=await create(files,folder?{admission:'local',[initialHistory]:{files,[folderColumns]:true}}:{});
    try{
      const pages=runtime.e.memory.buffer.byteLength/65536;
      if(folder)assert(pages>=384);
      else assert(pages>=256&&pages<384);
    }finally{await opened.close();}
  }
});

test('WASM reuses the working set after normal closes and rejected opens',async t=>{
  const runtime=await instantiate(wasm);
  const create=sessionFactory(runtime);
  const sample=Object.fromEntries(Array.from({length:2048},(_,i)=>['t/'+i+'.md','---\npriority: '+(i%4)+'\n---\nText.']));
  const keeper=await create({'keep.md':'Kept.'});
  t.after(()=>keeper.close());
  const cycle=async()=>{
    const session=await create(sample);
    try {
      assert.equal(session.catalog.records,2048);
      assert.equal((await session.query({where:'priority == 2',limit:7})).paths.length,7);
      assert.equal((await keeper.read('keep.md')).document,'Kept.');
    } finally { await session.close(); await session.close(); }
    await assert.rejects(create({...sample,'mdbase.yaml':'spec_version: 404'}),/open failed/);
  };
  await cycle();
  const size=runtime.e.memory.buffer.byteLength;
  for(let i=0;i<5;i++) await cycle();
  assert.equal(runtime.e.memory.buffer.byteLength,size);
});

test('raw wasm handle cannot be reused, lost to a short buffer or clobbered by another request', async () => {
  const {e,alloc} = await instantiate(wasm);
  const p = alloc(4096);
  const id = e.mdbase_session_new();
  assert.notEqual(id,0n);
  const command = (msg,handle=id) => {
    const input = typeof msg === 'string' ? Buffer.from(msg) : msg;
    new Uint8Array(e.memory.buffer,p,input.length).set(input);
    return e.mdbase_session_command(handle,p,input.length);
  };
  const output = n => {
    assert.equal(e.mdbase_session_output(id,p,4096),n);
    return JSON.parse(Buffer.from(e.memory.buffer,p,Number(n)));
  };
  assert.equal(command(new Uint8Array([255])),0n);
  assert.equal(command('{}',0n),0n);
  const size = command('{"action":"open","files":{}}');
  assert.ok(size>0n);
  assert.equal(e.mdbase_session_output(id,p,1),size);
  assert.equal(command('{"action":"open","files":{"s.md":""}}'),0n);
  assert.equal(output(size).version,1);
  assert.equal(e.mdbase_session_output(id,p,4096),0n);
  assert.deepEqual(output(command('{"action":"snapshot"}')).files,{});
  assert.equal(e.mdbase_session_close(id),1);
  const id2 = e.mdbase_session_new();
  assert.notEqual(id2,id);
  assert.equal(command('{}'),0n);
  assert.equal(e.mdbase_session_close(id),0);
  assert.equal(e.mdbase_session_close(id2),1);
  e.blood_free(p,4096);
});

test('native stdio accepts split UTF-8, recovers from bad frames and consumes a final partial line', async t => {
  const child = spawn(binary,['--session']);
  t.after(()=>child.kill());
  const lines = createInterface({input:child.stdout});
  const replies = [];
  lines.on('line',s=>replies.push(JSON.parse(s)));
  const done = once(child,'close');
  const text = '🧊'.repeat(15000);
  const data = Buffer.from(JSON.stringify({action:'open',files:{'x.md':text}})+'\r\n');
  child.stdin.write(data.subarray(0, data.indexOf(0xf0)+2));
  child.stdin.write(data.subarray(data.indexOf(0xf0)+2));
  child.stdin.write(Buffer.from([255,10]));
  child.stdin.end('{"action":"snapshot"}');
  assert.equal((await done)[0],0);
  assert.equal(replies.length,3);
  assert.equal(replies[0].valid,true);
  assert.equal(replies[1].valid,false);
  assert.equal(replies[2].files['x.md'],text);
});

test('native client reports missing executable',async () => {
  await assert.rejects(openNativeSession({},{executable:'build/no-such-executable'}), /ENOENT/);
});

for (const [name,create] of Object.entries(open)) {
  test(name + ' incremental ID, scope and unique value edits match a fresh collection at every step',async t=>{
    const input = {...files,
      'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: UTC, id_field: id}\n',
      'A.md':files['A.md'].replace('title: A','title: A\nid: first\nref: "[[second]]"'),
      'B.md':files['B.md'].replace('title: B','title: B\nid: second')};
    const db = await create(input,opts);
    t.after(()=>db.close());
    const engine = nativeEngine(binary);
    const ops = [{op:'validate',path:'A.md'},{op:'validate',path:'B.md'},{op:'validate_all'},{op:'query',types:['task']}];
    const compare = async () => {
      const cold = plan(engine,await db.snapshot(),ops,opts);
      const {version,...actual} = await db.plan(ops);
      assert.deepEqual(actual,cold);
      return actual.results[0];
    };
    assert.deepEqual((await compare()).resolved_links,{ref:'B.md'});
    assert.equal((await db.sync({'A.md':input['A.md']})).version,1);
    const stale = await db.sync({'A.md':'bad','mdbase.yaml':'spec_version: 1'});
    assert.equal(stale.valid,false);
    assert.deepEqual(await db.snapshot(),input);
    await db.sync({'B.md':input['B.md'].replace('title: B','title: A')});
    assert.equal((await compare()).valid,false);
    await db.sync({'A.md':input['A.md'].replace('id: first','id: second')});
    assert.deepEqual((await compare()).resolved_links,{});
    await db.sync({'B.md':'---\nid: third\n---\n'});
    assert.deepEqual((await compare()).resolved_links,{ref:'A.md'});
    await db.sync({'A.md':input['A.md'],'B.md':input['B.md']});
    for (const patch of [{title:'A'},{title:'C',id:'third'},{title:'D'},{title:'B',id:'second'}]) {
      const op = {op:'update',path:'B.md',patch};
      const expected = plan(engine,await db.snapshot(),op,opts);
      const {version,...actual} = await db.run(op);
      assert.deepEqual(actual,expected);
      await compare();
    }
    assert.equal((await db.read('B.md')).frontmatter.title,'B');
  });
}

for (const [name, create] of Object.entries(open)) {
  test(name + ' sync observes nested boundaries without losing opaque snapshot bytes',async t => {
    const extra = {'sub/q.md':'---\ntitle: Private\n---','sub/doc.json':'{}'};
    const db = await create({...files,...extra});
    t.after(()=>db.close());
    assert.equal(db.catalog.records,3);
    const marker = {'sub/mdbase.yaml':'corrupted'};
    assert.ok((await db.sync(marker)).valid);
    assert.equal(db.catalog.records,2);
    assert.deepEqual(await db.snapshot(),{...files,...extra,...marker});
    assert.equal((await db.plan({op:'create',path:'sub/y.md',body:'blocked'})).valid,false);
    await db.sync({'sub/q.md':'External edit'});
    assert.equal(db.catalog.records,2);
    await db.sync({'sub/mdbase.yaml':null});
    assert.equal(db.catalog.records,3);
    assert.equal((await db.snapshot())['sub/q.md'],'External edit');
    assert.ok((await db.plan({op:'read',path:'sub/q.md'})).valid);
  });
}
