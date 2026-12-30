import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {instantiate,loadReplay} from '../lib/wasm.mjs';
import {wasmTransport} from '../lib/session.mjs';

test('invalid UTF-8 and ordinary input errors leave the real engine available',async()=>{
  const name=process.env.MDBASE_DEV?'dev':'mdbase';
  const replay=await loadReplay(readFileSync('build/'+name+'.wasm'));
  const message='{"files":{},"operations":[]}';
  const expected=replay(message);
  assert(expected.length);
  assert.throws(()=>replay(Uint8Array.of(0xff)),/UTF-8/);
  assert.notDeepEqual(replay('{'),expected);
  assert.deepEqual(replay(message),expected);
});

// A tiny module with no imports. Calls trap with "unreachable" and cleanup
// traps with a different reason. A cleanup after a trap masks the first one.
// The allocator and session constructor succeed, even on a second call.
function trappingModule() {
  const section=(type,bytes)=>{
    assert(bytes.length<128);
    return [type,bytes.length,...bytes];
  };
  const expose=(name,index,kind=0)=>[name.length,...Buffer.from(name),kind,index];
  return new WebAssembly.Module(Uint8Array.from([
    0,97,115,109, 1,0,0,0,
    ...section(1,[1,0x60,0,1,0x7f]), // () -> i32
    ...section(3,[3,0,0,0]),
    ...section(5,[1,0,1]), // one memory, 64 KiB
    ...section(7,[7,
      ...expose('memory',0,2),...expose('blood_alloc',0),...expose('blood_free',2),
      ...expose('mdbase_replay',1),...expose('mdbase_session_new',0),
      ...expose('mdbase_session_command',1),...expose('mdbase_session_close',2),
    ]),
    ...section(10,[3,
      4,0,0x41,1,0x0b, // i32.const 1
      3,0,0x00,0x0b,   // unreachable
      7,0,0x41,1,0x41,0,0x6d,0x0b, // 1 / 0
    ]),
  ]));
}

test('a replay trap survives both cleanups and retires that instance',async()=>{
  const replay=await loadReplay(trappingModule());
  assert.throws(()=>replay('{}'),{name:'RuntimeError',message:/unreachable/});
  assert.throws(()=>replay('{}'),/retired/);
});

test('an escaping trap retires sibling sessions but leaves a new instance usable',async()=>{
  const module=trappingModule();
  const host=await instantiate(module);
  let closes=0;
  const first=wasmTransport(host,()=>{closes++;});
  const second=wasmTransport(host,()=>{closes++;});
  let original;
  assert.throws(()=>first.command('{}'),e=>{
    original=e;
    return e instanceof WebAssembly.RuntimeError && /unreachable/.test(e.message);
  });
  assert.throws(()=>second.command('{}'),e=>/retired/.test(e.message)&&e.cause===original);
  assert.throws(()=>wasmTransport(host),/retired/);
  first.close();second.close();first.close();
  assert.equal(closes,2);
  const fresh=await instantiate(module);
  assert.equal(fresh.alloc(4),1);
  assert.throws(()=>fresh.e.blood_free(1,4),WebAssembly.RuntimeError);
  assert.throws(()=>fresh.alloc(4),/retired/);
});
