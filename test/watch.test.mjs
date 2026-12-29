import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, renameSync, writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {loadEngine,openDirectory,watchDirectory} from '../lib/node.mjs';

const config = 'spec_version: "0.3.0"\nsettings: {id_field: id}\n';
const note = '---\nstatus: open\n---\nOne\nTwo\nThree\n';
const filtered = {where:'status == "open"',limit:1};
function fixture(t) {
  const root = mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','watch-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'mdbase.yaml'),config);
  writeFileSync(join(root,'a.md'),note);
  return root;
}
const kinds = batch=>batch.events.map(x=>x.kind);

for (const backend of ['native','wasm']) {
  test(backend+' external edits, real writes, subscriber failures and rescans stay consistent',async t=>{
    const root = fixture(t), errors = [], seen = [], checks = [];
    const watcher = await watchDirectory(root,{intervalMs:0,backend,onError:e=>errors.push(e.message)});
    t.after(()=>watcher.close());
    const engine = await loadEngine(backend);
    const edit = (name,source)=>writeFileSync(join(root,name),source);
    const paths = async()=>(await watcher.query(filtered)).paths;
    assert.deepEqual(await paths(), ['a.md']);
    const remove = watcher.onChange(batch=>{
      batch.events.length = 0;
      throw Error('bad consumer');
    });
    const stop = watcher.onChange(async ()=>{ throw Error('rejected consumer'); });
    const unsubscribe = watcher.onChange(batch=>{
      seen.push(batch);
      checks.push(paths());
    });
    const operation = openDirectory(engine,root).plan({op:'update',path:'a.md',patch:{status:'closed'}});
    assert.deepEqual(operation.apply(),['a.md']);
    const [first,duplicate] = await Promise.all([watcher.refresh(),watcher.refresh()]);
    assert.deepEqual(kinds(first),['record_modified']);
    assert.deepEqual(first.events[0].changed_fields,['status']);
    assert.deepEqual(duplicate.events,[]);
    assert.equal(first.version,duplicate.version);
    assert.deepEqual(await checks[0],[]);
    assert.deepEqual(errors,['bad consumer','rejected consumer']);
    remove(); stop();
    assert.deepEqual(kinds(seen[0]),['record_modified']);
    const second = readFileSync(join(root,'a.md'),'utf8');
    renameSync(join(root,'a.md'),join(root,'b.md'));
    edit('b.md',second.replace('closed','open'));
    const renamed = await watcher.refresh();
    assert.deepEqual(kinds(renamed),['record_renamed','record_modified']);
    assert.equal(renamed.events[0].previous_path,'a.md');
    assert.deepEqual(await checks[1],['b.md']);
    assert.deepEqual((await watcher.plan({op:'query',...filtered})).results[0].paths,['b.md']);
    const last = watcher.version;
    edit('mdbase.yaml','spec_version: broken\n');
    edit('b.md','staged');
    await assert.rejects(watcher.refresh(),/Observation rejected/);
    await assert.rejects(watcher.refresh(),/Observation rejected/);
    assert.match(watcher.lastError.message,/Observation rejected/);
    assert.equal(errors.length,3);
    assert.equal(watcher.version,last);
    assert.deepEqual(await paths(),['b.md']);
    edit('mdbase.yaml',config);
    edit('b.md',Buffer.from([255]));
    await assert.rejects(watcher.refresh(),/UTF-8/);
    const lock = join(root,'.mdbase-blood-txn');
    mkdirSync(lock);
    edit('b.md',note+'later');
    await assert.rejects(watcher.refresh(),/interrupted/);
    assert.equal(watcher.version,last);
    assert.equal(seen.length,2);
    rmSync(lock,{recursive:true});
    assert.deepEqual(kinds(await watcher.refresh()),['record_modified']);
    assert.equal(watcher.lastError,undefined);
    assert.equal(seen.length,3);
    assert.deepEqual(await checks[2],['b.md']);
    const dir = join(root,'nested');
    mkdirSync(dir);
    edit('nested/s.md','Local');
    assert.deepEqual(kinds(await watcher.refresh()),['record_created']);
    edit('nested/mdbase.yaml','');
    assert.deepEqual(kinds(await watcher.refresh()),['record_deleted']);
    assert.equal((await watcher.snapshot())['nested/s.md'],undefined);
    unsubscribe();
    edit('b.md',note);
    await watcher.refresh();
    assert.equal(seen.length,5);
    await Promise.all(checks);
    await watcher.close();
    await assert.rejects(watcher.refresh(),/closed/);
    assert.throws(()=>watcher.onChange(()=>{}),/closed/);
    assert.equal(watcher.closed,true);
  });
}

test('live watch pairs across polls and stops on abort', {timeout:35000},async t=>{
  const root = fixture(t);
  const abort = new AbortController();
  const done = Promise.withResolvers(),seen=[];
  const watcher = await watchDirectory(root,{
    intervalMs:75,signal:abort.signal,onChange:batch=>{ seen.push(batch); done.resolve(batch); },
  });
  t.after(()=>watcher.close());
  const start = performance.now();
  renameSync(join(root,'a.md'),join(root,'.saving'));
  assert.equal((await watcher.refresh()).pending,true);
  await wait(170);
  assert.equal(watcher.catalog.records,1);
  assert.equal((await watcher.read('a.md')).body,'One\nTwo\nThree\n');
  assert.equal(seen.length,0);
  renameSync(join(root,'.saving'),join(root,'b.md'));
  writeFileSync(join(root,'b.md'),note+'Extra\n');
  const batch = await done.promise;
  assert.ok(performance.now()-start>=5000);
  assert.deepEqual(kinds(batch),['record_renamed','record_modified']);
  assert.deepEqual(batch.events[1].changed_fields,[]);
  assert.equal(batch.events[0].path,'b.md');
  assert.deepEqual((await watcher.query(filtered)).paths,['b.md']);
  assert.equal(seen.length,1);
  abort.abort();
  assert.equal(watcher.closed,true);
  await watcher.close();
  await assert.rejects(watchDirectory(root,{signal:abort.signal}),{name:'AbortError'});
  await assert.rejects(watchDirectory(root,{windowMs:4999}),/5000/);
});

test('CLI prints a fresh filtered query per edit and exits after --count', {timeout:30000},async t=>{
  const {spawn} = await import('node:child_process');
  const {createInterface} = await import('node:readline');
  const {once} = await import('node:events');
  const root = fixture(t);
  for (const [exe,argv] of [[process.env.MDBASE_DEV?'build/dev':'build/mdbase',[]],
    [process.execPath,['bin/mdbase-blood.mjs']],[process.execPath,['bin/mdbase-blood.mjs','--native']]]) {
    writeFileSync(join(root,'a.md'),note);
    const child = spawn(exe,[...argv,'-C',root,
      'watch','query','--interval','75','--count','2','--where',filtered.where,'--limit','1']);
    t.after(()=>{if (child.exitCode===null) child.kill('SIGTERM');});
    const exit = once(child,'close');
    const errors = [];
    child.stderr.on('data',data=>errors.push(data.toString()));
    const input = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    const read = async()=>{
      const next = await input.next();
      assert.ok(!next.done,errors.join(' '));
      return JSON.parse(next.value);
    };
    const first = await read();
    assert.equal(first.kind,'ready');
    assert.deepEqual(first.query.paths,['a.md']);
    writeFileSync(join(root,'a.md'),note.replace('open','closed'));
    const second = await read();
    assert.equal(second.kind,'change');
    assert.deepEqual(kinds(second),['record_modified']);
    assert.deepEqual(second.query.paths,[]);
    writeFileSync(join(root,'a.md'),note);
    const third = await read();
    assert.deepEqual(third.query.paths,['a.md']);
    assert.equal(third.version,3);
    assert.deepEqual(await exit,[0,null]);
    assert.deepEqual(errors,[]);
  }
});
