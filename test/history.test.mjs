import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {RecordHistory,loadEngine,parse,stringify} from '../lib/node.mjs';

const example = parse(readFileSync('examples/history.json','utf8'));
const live = {path:'Café.md',document:'---\nstatus: ready\n---\nlocal\n'};
const original = {path:'Café.md',document:'---\nstatus: open\n---\noriginal\n'};
const incoming = {path:'a.md',document:'---\nstatus: done\n---\nother\n'};
const engine = await loadEngine('wasm');
const native = await loadEngine('native');

for (const [backend,run,check] of [['native',native,engine],['wasm',engine,native]]) {
  test(backend + ' observes ordered edits and retains recoverable sides across restarts',()=>{
    const history = new RecordHistory(run,example.state);
    const edits = structuredClone(example.mutations);
    const receipts = history.extend(edits.slice(0,5));
    assert.deepEqual(receipts.map(e=>e.status),['applied','merged','conflicted','conflicted','applied']);
    assert.deepEqual(receipts[2].conflicts.map(c=>c.kind),['field','body']);
    assert.deepEqual(receipts[2].conflicts[0].kept,{value:'ready'});
    assert.deepEqual(receipts[2].conflicts[0].lost,{value:'cancelled'});
    assert.deepEqual(receipts[3].conflicts[0].lost,{deleted:true});
    assert.equal(history.current('walk'),undefined);
    assert.equal(history.lookup('Trips/Track.md'),undefined);
    const removed = history.deleted('walk');
    assert.equal(removed.path,'Trips/Creek.md');
    assert.match(removed.document,/Trailhead at 8\nWater\nReturn by 4/);
    const resumed = new RecordHistory(check,history.checkpoint());
    assert.equal(resumed.version,0);
    const duplicate = RecordHistory.replay(check,history.serialize());
    assert.equal(duplicate.version,5);
    const results = history.extend(edits.slice(5),{ifVersion:5});
    assert.deepEqual(resumed.extend(edits.slice(5)),results);
    assert.deepEqual(duplicate.extend(edits.slice(5)),results);
    assert.equal(history.deleted('walk'),undefined);
    assert.deepEqual(duplicate.checkpoint(),resumed.checkpoint());
    assert.equal(history.current('walk').path,'Trips/Creek (2).md');
    assert.equal(history.lookup('TRIPS/track.MD').id,'walk');
    assert.equal(history.lookup('Trips/Creek.md').id,'birdwatch');
    assert.match(history.collection().read('Trips/Creek (2).md').body,/Bring water/);
    assert.equal(history.version,7);
    const serialized = history.serialize();
    receipts[2].conflicts[0].kept.value='changed';
    edits[0].ops[0].new.document='changed';
    assert.equal(history.serialize(),serialized);
    const tampered = history.archive();
    tampered.entries[2].conflicts[0].kept.value='changed';
    assert.throws(()=>RecordHistory.replay(check,tampered),/Receipt mismatch at mutation 2/);
    assert.throws(()=>RecordHistory.replay(check,'{"format":"other"}'),/record history archive/);
  });
  test(backend + ' refuses malformed observations, stale guards and duplicate targets atomically',()=>{
    const history = new RecordHistory(run,{files:{[live.path]:live.document},ids:{id:live.path}});
    const before=history.serialize();
    const valid = {id:'id',base:original,new:incoming};
    for (const [bad,code] of [
      [[{id:'id',base:original}],'invalid_request'],
      [[{id:'id',base:original,new:null,patch:{}}],'invalid_request'],
      [[{id:'id',base:original,new:{path:'../bad.md',document:'bad'}}],'invalid_request'],
      [[{id:'id',new:null}],'invalid_request'],
      [[valid,{...valid,new:{...incoming,path:'A2.md'}}],'duplicate_batch_path'],
      [[valid,{id:'a',new:{...incoming,path:'A.MD'}}],'duplicate_batch_path'],
      [[{...valid,if_revision:'sha256:'+'0'.repeat(64)}],'concurrent_modification'],
      [[], 'empty_mutation'],
      [Array(1001).fill(valid),'too_large']
    ]) {
      assert.throws(()=>history.extend([{ops:[{id:'x',new:{path:'x.md',document:''}}]},{ops:bad}]),
        err=>err.cause?.error?.code===code && err.cause.index===1 && !err.cause.state && !err.cause.entries);
      assert.equal(history.serialize(),before);
    }
    assert.throws(()=>history.append(valid,{ifVersion:1}),/version changed/);
    assert.equal(history.version,0);
    const clash = history.append(valid,{ifVersion:0});
    assert.equal(clash.status,'conflicted');
    assert.equal(history.current('id').path,incoming.path);
    assert.equal(history.current('id').document,live.document);
    assert.equal(history.lookup('CAFE\u0301.md').id,'id');
  });
  test(backend + ' checks identity maps and gives live holders precedence over aliases',()=>{
    const files = {'a.md':'before','m.md':'other','asset.txt':'unchanged'};
    for (const state of [
      {files,ids:{a:'a.md'}},{files,ids:{a:'a.md',b:'a.md'}},
      {files,ids:{a:'a.md',b:'m.md',c:'asset.txt'}},
      {files,aliases:{'unused.md':'not-present'}},
      {files,tombstones:{'a.md':live}},
      {files:{'a.md':'1','A.md':'2'}}
    ]) assert.throws(()=>new RecordHistory(run,state),/History rejected/);
    const history = new RecordHistory(run,{files});
    assert.equal(history.lookup('A.md').id,'a.md');
    history.append({id:'a.md',new:{path:'z.md',document:'after'}});
    assert.equal(history.lookup('a.md').path,'z.md');
    const other = {path:'A.md',document:'reuse'};
    history.append({id:'__proto__',new:other});
    assert.equal(history.lookup('a.md').id,'__proto__');
    assert.equal(history.current('toString'),undefined);
    history.append({id:'__proto__',base:other,new:null});
    assert.equal(history.lookup('A.md').id,'a.md');
    assert.equal(history.deleted('__proto__').document,'reuse');
    const restarted = RecordHistory.replay(check,history.archive());
    assert.deepEqual(restarted.checkpoint(),history.checkpoint());
    assert.equal(restarted.checkpoint().files['asset.txt'],'unchanged');
  });
}

test('history CLI pipes portable receipts from WASM to native and rejects changed outputs',()=>{
  const command = (args,input)=>spawnSync(process.execPath,['bin/mdbase-blood.mjs',...args],{input,encoding:'utf8'});
  const first = command(['history','examples/history.json','--archive']);
  assert.equal(first.status,0,first.stderr);
  const second = command(['--native','history','-'],first.stdout);
  assert.equal(second.status,0,second.stderr);
  const reply = parse(second.stdout);
  assert.ok(reply.verified);
  assert.equal(reply.version,7);
  assert.equal(reply.state.ids.walk,'Trips/Creek (2).md');
  const archive = parse(first.stdout);
  archive.entries[0].effects[0].path='tampered.md';
  const failed = command(['history','-'],stringify(archive));
  assert.equal(failed.status,2);
  assert.match(failed.stderr,/Receipt mismatch/);
  assert.equal(command(['history','examples/history.json','--apply']).status,2);
});
