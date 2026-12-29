import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {openHistoryStore as open} from '../lib/store.mjs';
import {RecordHistory,parse,nativeEngine,wasmEngine} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const backends=[{backend:'native',executable},{backend:'wasm',wasm}];
const engines=[nativeEngine(executable),await wasmEngine(wasm)];
const example=k=>parse(readFileSync('examples/'+k+'.json','utf8'));
const planner=example('planner'),files=example('files');
const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const code=k=>e=>e.cause?.error?.code===k;
const options={clock_ms:1767225600000};
const create=(id,path=id+'.md')=>({op:'create',id,path,body:'leaf\n'});
const update=(id,patch)=>({op:'update',id,patch});
const seed={files:{'Leaf.md':'one\ntwo\nthree\nfour\n'},ids:{note:'Leaf.md'},body_cache:{max_entries:3,max_bytes:2048}};
function database(t){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','history-store-'));
  const path=join(dir,'edits.sqlite');
  const stores=[];
  t.after(async()=>{
    for(const h of stores)await h.close();
    rmSync(dir,{recursive:true,force:true});
  });
  return {
    path,
    async load(i,opts={}){
      const h=await open(path,{...backends[i],...opts});
      stores.push(h);
      return h;
    },
    sql(fn){
      const db=new DatabaseSync(path);
      try{return fn(db);}finally{db.close();}
    }
  };
}

for(const [i,{backend}] of backends.entries()){
  test(backend+' keeps accepted commits, conflict sides and dismissals across a saved cut',async t=>{
    const db=database(t);
    const h=await db.load(i,{initial:planner.state});
    const log=new RecordHistory(engines[1-i],planner.state);
    assert.equal(h.version,0);
    const inputs=structuredClone(planner.mutations);
    const expected=log.extend(inputs);
    const first=h.extend(inputs.slice(0,2),{key:'hike/1',ifVersion:0});
    inputs[0].ops[0].id='mutated by caller';
    const result=await first;
    assert.deepEqual(result,{key:'hike/1',from:0,version:2,replayed:false,entries:expected.slice(0,2)});
    result.entries[0].effects.length=0;
    assert.equal(await h.saveCheckpoint(),2);
    const {ops,...opts}=inputs[2];
    assert.deepEqual(await h.preview(ops,{...opts,ifVersion:2}),expected[2]);
    assert.equal(h.version,2);
    const tail=await h.extend(inputs.slice(2),{key:'hike/2',ifVersion:2});
    assert.deepEqual(tail.entries,expected.slice(2));
    const clash={key:'hike/2',ordinal:0,version:4,conflict:expected[3].conflicts[0],dismissedBy:null};
    assert.deepEqual(await h.conflicts(),[clash]);
    assert.deepEqual(await h.verify(),{version:4,commits:2,checkpoint:2});
    assert.deepEqual(await h.checkpoint(),log.checkpoint());
    await h.close();
    const peer=await db.load(1-i);
    assert.equal(peer.version,4);
    assert.deepEqual(await peer.lookup('Trips/Walk.md'),log.current('walk'));
    assert.deepEqual(await peer.query({where:'status == "done"'}),log.collection().query({where:'status == "done"'}));
    const same=await peer.extend(planner.mutations.slice(0,2),{key:'hike/1',ifVersion:0});
    assert.deepEqual(same,{key:'hike/1',from:0,version:2,replayed:true,entries:expected.slice(0,2)});
    assert.deepEqual(await peer.receipt('hike/1'),same);
    assert.equal(await peer.receipt('absent'),undefined);
    await assert.rejects(peer.submit(create('other'),{...options,key:'hike/1'}),code('key_reused'));
    const dismiss={op:'conflict_dismiss',mutation:'hike/2',id:'walk'};
    await peer.submit(dismiss,{...options,key:'hike/3',ifVersion:4});
    log.submit(dismiss,options);
    assert.deepEqual(await peer.conflicts(),[]);
    assert.deepEqual(await peer.conflicts({includeDismissed:true}),[{...clash,dismissedBy:'hike/3'}]);
    assert.deepEqual(await peer.archive(),log.archive());
    assert.deepEqual(RecordHistory.replay(engines[i],await peer.archive()).checkpoint(),log.checkpoint());
    assert.deepEqual(await peer.verify(),{version:5,commits:3,checkpoint:2});
    assert.deepEqual((await peer.changes({after:1,limit:2})).map(x=>[x.from,x.version]),[[0,2],[2,4]]);
    assert.deepEqual((await peer.changes({after:2})).map(x=>x.key),['hike/2','hike/3']);
    assert.deepEqual((await peer.changes({after:5})),[]);
    assert.equal((await peer.plan({op:'read',path:'Weekend.md'},{ifVersion:5})).version,5);
    assert.equal((await peer.read('Trips/Creek.md')).frontmatter.priority,1);
    await assert.rejects(peer.checkpoint({ifVersion:3}),code('concurrent_modification'));
    await assert.rejects(peer.saveCheckpoint({ifVersion:0}),code('concurrent_modification'));
    await peer.close();
    await assert.rejects(peer.refresh(),/closed/);
  });
  test(backend+' reopens old body versions, rejects bad batches and accepts a corrected retry',async t=>{
    const db=database(t);
    const h=await db.load(i,{initial:seed});
    const base=seed.files['Leaf.md'],host=base.replace('three','THREE');
    const fromDisk={id:'note',base:{path:'Leaf.md',document:base},new:{path:'Leaf.md',document:host}};
    await h.capture(fromDisk,{key:'fs'});
    const before=await h.checkpoint();
    const candidate={op:'update',id:'note',body_base:hash(base),body:base.replace('one','ONE')};
    const writes=[{...options,stage:'submit',source:'api',details:true,ops:[candidate]},{ops:[]}];
    await assert.rejects(h.extend(writes,{key:'merge'}),e=>e.cause.index===1);
    assert.deepEqual(await h.checkpoint(),before);
    assert.equal(await h.receipt('merge'),undefined);
    assert.equal(await h.saveCheckpoint(),1);
    await h.close();
    const peer=await db.load(1-i);
    const result=await peer.submit(candidate,{...options,key:'merge'});
    assert.deepEqual(result.entries[0].details.base_text_fills,[{op_index:0,text:base}]);
    assert.equal((await peer.holder('note')).document,host.replace('one','ONE'));
    await peer.submit({op:'delete',id:'note'},{key:'erase'});
    assert.equal(await peer.holder('note'),undefined);
    assert.equal((await peer.deleted('note')).document,host.replace('one','ONE'));
    assert.deepEqual(await peer.verify(),{version:3,commits:3,checkpoint:1});
  });
  test(backend+' preserves file sizes up to unsigned 64-bit and stable aliases',async t=>{
    const db=database(t);
    const h=await db.load(i,{initial:files.state});
    await h.extend(files.mutations,{key:'files'});
    const op=structuredClone(files.mutations[1].ops[0]);
    op.id='big';op.path='Big.png';op.content.size=18446744073709551615n;
    const info=await h.append(op,{source:'api',key:'large',clock_ms:42});
    await h.saveCheckpoint();
    await h.close();
    const peer=await db.load(1-i);
    assert.equal((await peer.lookup('big.png')).content.size,op.content.size);
    assert.deepEqual((await peer.receipt('large')).entries,info.entries);
    const replay=RecordHistory.replay(engines[i],await peer.archive());
    assert.deepEqual(await peer.checkpoint(),replay.checkpoint());
    assert.equal((await peer.verify()).commits,2);
  });
}

test('same key wins once, guarded contenders conflict and unguarded writers replan',async t=>{
  const db=database(t);
  const a=await db.load(0),b=await db.load(1);
  const both=[a,b];
  const first=await Promise.all(both.map(h=>h.submit(create('a'),{key:'common',ifVersion:0})));
  assert.deepEqual(first.map(x=>x.replayed).sort(),[false,true]);
  const guarded=await Promise.allSettled(both.map((h,i)=>h.submit(update('a',{count:i}),{key:'c'+i,ifVersion:1})));
  assert.equal(guarded.filter(x=>x.status==='fulfilled').length,1);
  assert.ok(code('concurrent_modification')(guarded.find(x=>x.status==='rejected').reason));
  const writes=await Promise.all(Array.from({length:24},(_,i)=>both[i%2].submit(update('a',{['k'+i]:i}),{key:'w'+i})));
  assert.deepEqual(writes.map(x=>x.version).sort((a,b)=>a-b),Array.from({length:24},(_,i)=>i+3));
  assert.equal(await a.refresh(),26);
  assert.equal(await b.refresh(),26);
  assert.deepEqual(await a.checkpoint(),await b.checkpoint());
  const fields=(await a.read('a.md')).frontmatter;
  for(let i=0;i<24;i++)assert.equal(fields['k'+i],i);
  assert.deepEqual(await b.verify(),{version:26,commits:26,checkpoint:null});
});

test('a failed SQLite publication discards tentative in-memory edits',async t=>{
  const db=database(t);
  const a=await db.load(1,{initial:planner.state});
  db.sql(db=>db.exec("CREATE TRIGGER fail BEFORE INSERT ON mdb_conflicts BEGIN SELECT RAISE(ABORT,'late constraint'); END"));
  await assert.rejects(a.extend(planner.mutations,{key:'transaction'}),/late constraint/);
  assert.equal(a.version,0);
  assert.equal(await a.receipt('transaction'),undefined);
  assert.equal(await a.holder('walk'),undefined);
  assert.deepEqual(await a.changes(),[]);
  assert.deepEqual(await a.conflicts(),[]);
  db.sql(db=>db.exec('DROP TRIGGER fail'));
  const next=await a.extend(planner.mutations,{key:'transaction'});
  assert.equal(next.version,4);
  assert.equal(next.replayed,false);
  assert.equal((await a.conflicts()).length,1);
});

test('protect existing databases, original inputs, submission policy and keys',async t=>{
  const db=database(t);
  const a=await db.load(1,{initial:seed,admission:'synced'});
  await assert.rejects(db.load(0,{initial:{files:{}}}),code('initial_state_mismatch'));
  await assert.rejects(db.load(1,{admission:'local'}),code('admission_mismatch'));
  await db.load(1,{initial:seed});
  for(const key of [undefined,'','a\0b',5,'\ud800'])await assert.rejects(a.submit(create('bad'),{key}),TypeError);
  const large={...create('huge'),body:'z'.repeat(1048577)};
  await assert.rejects(a.submit(large,{stage:'head',key:'large'}),code('too_large'));
  assert.equal(a.version,0);
  assert.equal(await a.receipt('large'),undefined);
  const other=database(t);
  other.sql(db=>db.exec('CREATE TABLE important(value TEXT)'));
  await assert.rejects(other.load(1),code('not_history_store'));
  assert.deepEqual(other.sql(db=>db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(x=>x.name)),['important']);
});
test('reject damaged initial state, checkpoint, suffix and a mismatched prefix during full audit',async t=>{
  const db=database(t);
  const a=await db.load(1);
  await a.submit(create('a'),{key:'1'});
  await a.saveCheckpoint();
  await a.submit(create('b'),{key:'2'});
  await a.close();
  for(const [table,field,where,fast] of [['mdb_edits','request','version=1',true],
    ['mdb_edits','entries','version=2',false],['mdb_checkpoint','state','1',false],['mdb_initial','initial','1',false]]){
    const orig=db.sql(db=>db.prepare('SELECT '+field+' AS value FROM '+table+' WHERE '+where).get().value);
    const replace=value=>db.sql(db=>db.prepare('UPDATE '+table+' SET '+field+'=? WHERE '+where).run(value));
    replace(orig+' ');
    if(fast){
      const h=await db.load(1);
      await assert.rejects(h.verify(),code('history_corrupt'));
      await h.close();
    }else await assert.rejects(db.load(1),code('history_corrupt'));
    replace(orig);
  }
  const h=await db.load(1);
  assert.deepEqual(await h.verify(),{version:2,commits:2,checkpoint:1});
});
