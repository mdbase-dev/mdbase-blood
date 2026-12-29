// Independent full-document submissions, each starting from the same
// source snapshot in both planners. Compare every output byte on success.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine, wasmEngine, stringify} from '../lib/node.mjs';
import {instant, seed, rustBatch} from './rust-collection.mjs';

const dev = process.argv.includes('--dev');
const engines = [nativeEngine(dev?'build/dev':'build/mdbase'),
  await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'))];
const task = readFileSync('examples/tasks/_types/task.md','utf8');
const config = 'spec_version: "0.3.0"\nsettings:\n  validation: error\n  timezone: UTC\n';
const stored = task.replace('collection:\n','collection:\n  path:\n    pattern: "Tasks/{title}.md"\n    fields: [title]\n');
const revision = text=>'sha256:'+createHash('sha256').update(text).digest('hex');
let state = 0xabccdef;
const pick = xs=>xs[Math.floor(((state=(Math.imul(1664525,state)+1013904223)>>>0)*xs.length)/2**32)];
function sample(i) {
  const type = i%3;
  const eol = i%7 ? '\n' : '\r\n';
  const original = 'Tasks/Café.md';
  const moved = 'Tasks/Changed.md';
  const path = i%5===0 ? moved : original;
  const target = pick([original,original,original,original,'Tasks/New.md',moved,'Tasks/Taken.md']);
  const title = type===2 ? '' : 'title: "Café"  # original spelling\n';
  const fields = '---\n'+(type?'type: task\n':'')+title+'status: open\npriority: 2\ntags: [a, b]\n---\n';
  const text = fields+'alpha\nβ\n🪴\ndelta\nepsilon\n';
  const edit = (t,side)=>{
    const tag = side==='proposal' ? 'x' : 'y';
    const variant = pick([0,1,2,3,4,5,6,7,8,9,10,11]);
    const change = [
      s=>s, s=>s.replace('status: open','status: done'),
      s=>s.replace('priority: 2','priority: '+(side==='proposal'?3:5)),
      s=>s.replace('tags: [a, b]','tags: [a, '+tag+']'),
      s=>s.replace('alpha','alpha'+tag),s=>s.replace('delta','δ'+tag),
      s=>s.replace('🪴\n',''),s=>s+'new '+tag+'\n',
      s=>s.replace('priority: 2\n',''),s=>s.replace('status:',tag+': 9\nstatus:'),
      s=>s.replace('tags: [a, b]\n',''), s=>s.replace('β','b'+tag)
    ];
    return change[variant](t);
  };
  let current = edit(edit(text,'current'),'current');
  let proposal = edit(edit(text,'proposal'),'proposal');
  if (i%13===0) proposal = proposal.replace('status:', 'status: broken #');
  if (i%11===0 && type===2) proposal = proposal.replace('type: task','type: task\ntitle: Edited by user');
  const format = s=>(i%23===0?'\ufeff':'')+s.replaceAll('\n',eol);
  current = format(current);
  const files = {'mdbase.yaml':config,[path]:current,'Tasks/Taken.md':'Occupied\n'};
  if(type) files['_types/task.md'] = type===2 ? stored : task;
  const op = {op:'save',path,to:target,base:{path:original, document:format(text)},document:format(proposal),
    seed,clock:instant};
  if(i%19===0) op.if_revision = revision(i%38===0 ? current : 'stale');
  return {op:'collection',files,operations:[op]};
}
const counts = {};
const mismatches = [];
const total = 1536;
for (let start=0; start<total; start+=64) {
  const requests = Array.from({length:64},(_,j)=>sample(start+j));
  const rust = rustBatch(requests);
  const actual = engines[0].batch(requests);
  assert.deepStrictEqual(engines[1].batch(requests),actual);
  for (let j=0; j<requests.length; j++) {
    const a = actual[j].results[0], r = rust[j].results[0];
    const name = r.valid ? 'saved' : r.error.reason ?? r.error.code;
    counts[name] = (counts[name]??0)+1;
    const want = r.valid ? r : {valid:false,code:r.error.code==='conflict' ?
      (['path_conflict','path_taken','duplicate_value'].includes(name)?name:'concurrent_modification') : r.error.code==='invalid_request' && name==='type_membership_changed' ? name : r.error.code};
    const got = a.valid ? {valid:true,path:a.path,document:a.document} : {valid:false,code:a.error.code};
    if (!isDeepStrictEqual(got,want) || (!a.valid && Object.keys(actual[j].changes).length)) {
      mismatches.push({i:start+j,request:requests[j],expected:r,actual:a,changes:actual[j].changes});
    }
  }
}
console.log('Editor saves against Connect\'s document planner:',total,'('+mismatches.length+' differences)',counts);
if (mismatches.length) {
  writeFileSync('build/save-diffs.json',stringify(mismatches,2));
  for (const {i,expected,actual} of mismatches.slice(0,5)) console.error(i,expected.error??expected.path,actual.error??actual.path);
  process.exitCode=1;
}
