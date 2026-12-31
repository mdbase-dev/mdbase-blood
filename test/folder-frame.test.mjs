import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';
import {instantiate} from '../lib/wasm.mjs';
import {initialHistory,folderBytes,folderColumns} from '../lib/session.mjs';
import {folderFrame} from '../lib/local-guard.mjs';

const exe=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(exe+'.wasm');
const openers={native:(files,options)=>openNativeSession(files,{...options,executable:exe}),wasm:await wasmSessions(bytes)};
const sample=[
  ['mdbase.yaml','spec_version: "0.3.0"\nsettings: {timezone: UTC}\n',0],
  ['_types/task.md','---\nname: task\n---\n',1829319549264],
  ['a.md','\ufeff---\r\ntype: task\r\n---\r\n日本語 💐\0x',-38143],
  ['b/城.md','',7],
  ['e\u0301/я.md','One\n😀\r\n'.repeat(13000),54],
  ['nested/mdbase.yaml'],
];
function encode(items) {
  const rows=items.map(([key,text,ms])=>text===undefined?[key]:[key,Buffer.byteLength(text),'','','',ms]);
  const bodies=Buffer.from(items.map(([,text])=>text??'').join(''));
  return folderFrame([[],[],rows],bodies);
}
const files=Object.fromEntries(sample.map(([k,text])=>[k,text??'']));
const mtimes=Object.fromEntries(sample.filter(row=>row.length===3).map(([k,_,ms])=>[k,ms]));

for(const [backend,open] of Object.entries(openers)) {
  test(backend+' admits the same file bytes, markers, IDs and signed times as history_open',async t=>{
    const baseline=await open(files,{admission:'local',[initialHistory]:{files,mtimes}});
    t.after(()=>baseline.close());
    const parts=encode(sample);
    const quick=await open(files,{admission:'local',[initialHistory]:{files,[folderColumns]:true,[folderBytes]:parts}});
    t.after(()=>quick.close());
    // Exercise copy ownership after the transport has released its input.
    parts.forEach(p=>p.fill(0xa5));
    const checkpoint={action:'history_checkpoint'};
    const state=await quick.send(checkpoint);
    assert.equal(state.valid,true);
    assert.deepEqual(state,await baseline.send(checkpoint));
    const attach={action:'local_attach',admit:true,prior:[],aliases:{},previous_resources:[],
      file_ids:{},seed:'1'.repeat(64),clock_ms:1};
    const result=await quick.send(attach);
    assert.equal(result.valid,true);
    assert.deepEqual(result,await baseline.send(attach));
    assert.deepEqual(await quick.send(checkpoint),await baseline.send(checkpoint));
  });
  test(backend+' keeps ordinary history errors and closes after rejected binary opens',async()=>{
    for(const invalid of [
      [['a.md','same',0],['a.md','same',0]],
      [['../escape.md','x',1]],
      [['x.md']],
      [['\0','',50]],
      [['invalid.md','x'.repeat(1048577),0]],
    ]) {
      await assert.rejects(open({}, {admission:'local',[initialHistory]:{[folderBytes]:encode(invalid)}}),/open failed/);
    }
    assert.equal(folderFrame([null,null,[['a.md',0,'','','',Infinity]]],Buffer.alloc(0)),undefined);
  });
}

test('the native child rejects early EOF, an overlong header and an impossible frame size',()=>{
  const frame=Buffer.concat(encode([['a.md','valid\n',1]]));
  const wrong=Buffer.from(frame);
  wrong.writeUInt32LE(0xffffffff,4);
  for(const input of [Buffer.alloc(0),frame.subarray(0,12),frame.subarray(0,-1),Buffer.concat([frame,Buffer.from([1])]),wrong]) {
    const child=spawnSync(exe,['--session-folder'],{input,encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr);
    assert.equal(JSON.parse(child.stdout).valid,false);
  }
});

test('Wasm validates every boundary and maintains a single reply per handle',async()=>{
  const {e,alloc}=await instantiate(bytes);
  const original=Buffer.concat(encode([['é.md','🐝',-5],['b.md','ok',4]]));
  const ptr=alloc(65536),handle=e.mdbase_session_new();
  function send(frame){
    new Uint8Array(e.memory.buffer,ptr,frame.byteLength).set(frame);
    const n=e.mdbase_session_folder(handle,ptr,frame.length);
    assert.ok(n>1n&&n<65536n);
    assert.equal(e.mdbase_session_folder(handle,ptr,frame.length),0n);
    assert.equal(e.mdbase_session_output(handle,ptr,1),n);
    assert.equal(e.mdbase_session_output(handle,ptr,65536),n);
    return JSON.parse(Buffer.from(e.memory.buffer,ptr,Number(n)).toString());
  }
  try {
    for(let len=0;len<original.length;len++){
      const frame=Buffer.from(original.subarray(0,len));
      if(len>=8)frame.writeUInt32LE(len,4);
      assert.equal(send(frame).valid,false,'truncated at '+len);
    }
    for(const index of [0,4,8,12,16,20,32,original.length-6]){
      const frame=Buffer.from(original);
      frame[index]=255;
      assert.equal(send(frame).valid,false,'invalid byte at '+index);
    }
    const split=Buffer.from(original);
    split.writeUInt32LE(3,20);
    split.writeUInt32LE(3,16+16+Buffer.byteLength('é.md')+4);
    assert.equal(send(split).valid,false);
    assert.equal(send(original).valid,true);
    assert.equal(send(original).valid,false);
  } finally {
    e.mdbase_session_close(handle);
    e.blood_free(ptr,65536);
  }
});
