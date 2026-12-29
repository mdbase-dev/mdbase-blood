// One ordered trace per request. Each editor can submit a mutation from any
// version it has seen, including a note whose current path no longer exists.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const dev = process.argv.includes('--dev');
const engines = [nativeEngine(dev?'build/dev':'build/mdbase'),
  await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'))];
let entropy = 0xf00dbeef;
const random = n=>Math.floor(((entropy=(Math.imul(entropy,1664525)+1013904223)>>>0)*n)/2**32);
const pick = array=>array[random(array.length)];
const task = readFileSync('examples/tasks/_types/task.md','utf8')
  .replace('collection:\n','collection:\n  merge:\n    priority: min\n');
const names = ['a.md','B.md','Third.md','Café.md','inbox/🌳.md','inbox/note.md'];
const choices = [...names,'b.md','Third (2).md','Cafe\u0301.md','a (2).md','new.md','NEW.md','inbox/moved.md'];
const config = 'spec_version: "0.3.0"\nsettings:\n  validation: error\n';
const stats = {traces:0,mutations:0,edits:0,applied:0,merged:0,conflicted:0,puts:0,deletes:0,aliases:0};
const kinds = {};
function sample(serial) {
  const files = {'mdbase.yaml':config};
  const ids = {};
  const variants = {};
  const typed = serial%2===1;
  if (typed) files['_types/task.md']=task;
  for (let i=0; i<8; i++) {
    const id = 'r'+i;
    const head = '---\n'+(typed?'type: task\n':'')+'title: "Title '+i+'"\npriority: 3\nstatus: open\ntags: [x, y]\n---\n';
    const path = i<6 ? names[i] : 'new'+i+'.md';
    const document = (head+'first\nsecond\nthird\nfourth\n').replaceAll('\n',serial%6 ? '\n' : '\r\n');
    variants[id]=[{path,document}];
    if (i<6) { ids[id]=path; files[path]=document; }
  }
  const mutations = [];
  for (let t=0;t<48;t++) {
    const ops=[];
    const keyset = new Set();
    for (let j=0;j<(t%4===0?3:1);j++) {
      const id = 'r'+random(8);
      if (ops.some(op=>op.id===id)) continue;
      const known = variants[id];
      const base = pick([known[0],known.at(-1),pick(known)]);
      let {path,document}=base;
      const salt = serial+'-'+t+'-'+j;
      if (!random(6)) { ops.push({id,base,new:null}); continue; }
      if (!random(3)) path=pick(choices);
      const key = path.normalize('NFC').toLowerCase();
      if (keyset.has(key)) continue;
      keyset.add(key);
      switch(random(12)) {
        case 0: document=document.replace(/priority: \d+/,'priority: '+(1+random(5))); break;
        case 1: document=document.replace('status: open','status: done'); break;
        case 2: document=document.replace(/title: [^\n\r]+/,'title: "Change '+salt+'"'); break;
        case 3: document=document.replace('first','A'+salt); break;
        case 4: document=document.replace('fourth','Z'+salt); break;
        case 5: document=document.replace(/tags: .+\]/,'tags: [x, tag'+salt+']'); break;
        case 6: document=document.replace(/priority: \d+\r?\n/,''); break;
        case 7: document+='Added '+salt+'\n'; break;
        case 8: document=document.replace('second','middle'+salt); break;
        case 9: document=document.replace('title:','# inline note\nalias:'); break;
        case 10: document='---\nbroken: [\n---\nraw\n'; break;
      }
      const next = {path,document};
      ops.push({id,base:random(5)?base:null,new:next});
      known.push(next);
    }
    mutations.push({ops});
  }
  return {op:'record_history',state:{files,ids},mutations};
}

const diffs=[];
for (let start=0;start<64;start+=8) {
  const batch = Array.from({length:8},(_,i)=>sample(start+i));
  const rust = rustBatch(batch.map(request=>({operations:[request]})));
  const actual = engines[0].batch(batch);
  assert.deepEqual(engines[1].batch(batch),actual);
  const prefix = engines[1].batch(batch.map(req=>({...req,mutations:req.mutations.slice(0,17)})));
  const tail = engines[0].batch(batch.map((req,i)=>({...req,state:prefix[i].state,mutations:req.mutations.slice(17)})));
  for (const [i,request] of batch.entries()) {
    const want=rust[i].results[0], got=actual[i];
    assert.equal(want.valid,true,stringify(want.error));
    assert.equal(got.valid,true,stringify(got.error));
    assert.deepEqual({...tail[i],entries:[...prefix[i].entries,...tail[i].entries]},got);
    stats.traces++; stats.mutations+=request.mutations.length;
    for (const m of request.mutations) stats.edits+=m.ops.length;
    for (const entry of want.entries) {
      stats[entry.status]++;
      stats.aliases+=entry.aliases.length;
      for (const e of entry.effects) stats[e.kind==='put_record'?'puts':'deletes']++;
      for (const c of entry.conflicts) kinds[c.kind] = (kinds[c.kind]??0)+1;
    }
    if (!isDeepStrictEqual(want,got)) {
      const index=want.entries.findIndex((e,j)=>!isDeepStrictEqual(e,got.entries[j]));
      const field=index<0?'state':index;
      diffs.push({trace:start+i,index,mutation:request.mutations[index],
        expected:index<0?want.state:want.entries[field],actual:index<0?got.state:got.entries[field],request});
    }
  }
}
console.log('External histories vs Connect',JSON.stringify(stats),JSON.stringify(kinds));
if (diffs.length) {
  writeFileSync('build/history-diffs.json',stringify(diffs,2));
  console.log(diffs.length,'traces differ',diffs.slice(0,8).map(({trace,index})=>[trace,index]));
  process.exitCode=1;
}
