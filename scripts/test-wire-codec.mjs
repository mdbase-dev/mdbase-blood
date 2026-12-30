// Byte and type parity against mdbn-wire. No secret or production frames.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {loadReplay} from '../lib/wasm.mjs';

const fixtures = '.reference/wire/runtime/conformance/wire';
const wasm = await loadReplay(readFileSync('build/wire-blood.wasm'));
const data = [];
function put(label, bytes) {
  data.push([label, typeof bytes === 'string' ? bytes : bytes.toString('hex')]);
}
const names = readdirSync(fixtures, {recursive:true}).filter(f=>f.endsWith('.cbor')).sort();
assert.equal(names.length, 181);
for (const name of names) put(name, readFileSync(join(fixtures,name)));
put('empty', '');
for (let i=0;i<256;i++) put('one byte', Buffer.from([i]));
for (let i=0;i<65536;i++) put('two bytes', Buffer.from([i>>8,i&255]));
for (const length of [0,1,23,24,25,255,256,257,65535,65536]) {
  const buf=Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(length));
  for (let major=0;major<6;major++) {
    const byte = ai => Buffer.from([(major<<5)|ai]);
    const ai = length<24?length:length<256?24:length<65536?25:26;
    const n = ai<24?0:1<<(ai-24);
    const head = Buffer.concat([byte(ai),buf.subarray(8-n)]);
    const text = Buffer.alloc(length,97);
    const body = major<2?Buffer.alloc(0):major===2||major===3?text:major===4?Buffer.alloc(length,0xf6):Buffer.alloc(0);
    if (major<5 || length===0) put('boundary',Buffer.concat([head,body]));
    for (const other of [24,25,26,27]) {
      const width=1<<(other-24);
      put('head',[byte(other),buf.subarray(8-width)].map(v=>v.toString('hex')).join(''));
    }
  }
}
for (const n of [0,1,126,127,128,129,130,256]) {
  put('array depth','81'.repeat(n)+'00');
  put('map depth','a100'.repeat(n)+'f6');
}
for (const key of ['00','01','1bffffffffffffffff','60','64636166c3','65636166c3a9','6663616665cc81']) {
  put('map duplicate','a2'+key+'f4'+key+'f5');
}
for (const raw of ['00','01','7ff0000000000000','fff0000000000000','7ff8000000000000',
    '7fefffffffffffff','0010000000000000','0000000000000001','8000000000000000',
    '400921fb54442d18','bff0000000000000','ffffffffffffffff']) {
  for (const head of ['fb','1b','3b']) put('numeric',head+raw);
}
// Deterministic, independently constructed numeric records with stable
// unsorted text fields. No JS Number conversion of the 64-bit payloads.
let seed=99;
const next=()=>seed=(Math.imul(seed,1664525)+1013904223)>>>0;
for(let i=0;i<4096;i++) {
  const v=Buffer.allocUnsafe(8);
  v.writeUInt32BE(next());
  v.writeUInt32BE(next(),4);
  const arg=v.toString('hex');
  const txt=Buffer.from(['é','e\u0301','零','👋','\0'][i%5]);
  put('structured','a4001b'+arg+'013b'+arg+'02fb'+arg+'03a2617a48'+arg+'6161'+(96+txt.length).toString(16)+txt.toString('hex'));
}
function processReplay(exe, input) {
  const run=spawnSync('build/'+exe,[],{input,encoding:'utf8',maxBuffer:64*1024*1024});
  if(run.error) throw run.error;
  assert.equal(run.status,0,exe+' '+run.signal+' '+run.stderr.slice(0,350));
  return run.stdout;
}
const outcomes = new Map();
let rejected=0,fixtureInvalid=0;
for(let i=0;i<data.length;i+=4096) {
  const batch=data.slice(i,i+4096);
  const input=batch.map(([,hex])=>'x'+hex+'\n').join('');
  const raw=processReplay('wire-oracle',input);
  const expected=raw.trimEnd().split('\n');
  assert.equal(expected.length,batch.length);
  for(const [name,output] of [['native',processReplay('wire-blood',input)],
                              ['wasm',new TextDecoder().decode(wasm(input))]]) {
    if(output===raw) continue;
    const rows=output.trimEnd().split('\n');
    for(const [j,[label,hex]] of batch.entries()) {
      if(rows[j]!==expected[j]) throw new Error([name,i+j,label,hex.slice(0,140),'expected',expected[j].slice(0,140),
        'received',rows[j]?.slice(0,140)].join(' '));
    }
    throw new Error('unexpected trailing results in '+name);
  }
  for(let j=0;j<batch.length;j++) {
    const [label,hex]=batch[j], row=expected[j];
    if(row.startsWith('!')) {
      rejected++;
      if(i+j<names.length) fixtureInvalid++;
      outcomes.set(row.slice(1),(outcomes.get(row.slice(1))??0)+1);
      continue;
    }
    assert.equal(row.split(':')[1],hex,label);
  }
}
console.log('mdb-cbor/1 agreement across Connect, native Blood and Wasm',data.length,
  'inputs,',rejected,'rejections,',names.length,'Connect fixtures,',fixtureInvalid,'fixture syntax errors');
console.log(Object.fromEntries(outcomes));
