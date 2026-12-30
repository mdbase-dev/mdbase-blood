// This module also runs in a dedicated browser Worker. Each turn uses a
// fresh runtime instance. Only the SDK's SQL database crosses a turn.
import {AppWasmRuntime} from './src/app-host/wasm-runtime.ts';
import {initializeAppCollectionConfig} from './src/app-host/collection-timezone.ts';
import {connect, inProcessConnector} from './src/thin-client.ts';
import {uuidv7} from './src/values.ts';

function check(ok, message) {
  if (!ok) throw new Error(message);
}
async function committed(promise) {
  const write = await promise;
  await write.confirmed;
  check(!write.receipt.problem, 'unconfirmed write');
  return write;
}

export function makeFixture(first) {
  return {first, collection:uuidv7(), replicaId:uuidv7(), deviceId:uuidv7(), turn:0, requests:0};
}

export function backend(state) {
  return (state.first === 'blood') !== Boolean(state.turn % 2) ? 'blood' : 'reference';
}

const include={document:true, body:true};
const prose='Field notes — 東京\n\n'+'water ↑\n'.repeat(32768);
const newPath='Samples/South bank.md';

export async function turn(state, bytes, storage, measured=true, interrupt) {
  const {collection,replicaId,deviceId,turn:phase}=state;
  const engine=backend(state);
  const expected=phase===0?'fresh':state.unclean?'unclean':'existing';
  check(storage.opened===expected, 'unexpected database state '+storage.opened+' at '+phase);
  const runtime=await AppWasmRuntime.create(bytes, storage.sql);
  const x=runtime.x;
  const tracked=engine==='blood'&&measured;
  check((typeof x.blood_requests==='function')===tracked, 'wrong runtime supplied');
  const before=tracked?x.blood_requests():0;
  check(before===0, 'instance reused');
  let db;
  const read=id=>db.get(id,{include});
  try {
    runtime.openUnsyncedConsuming({collection,replicaId,deviceId,opened:storage.opened,sqliteVersion:storage.sqliteVersion});
    check(runtime.observations().status.mode==='local_only','expected local mode');
    if (phase===0) await initializeAppCollectionConfig(runtime,collection,'Australia/Melbourne',new AbortController().signal);
    db=await connect({app:{name:'sqlite-compatibility',version:'1'}, connector:inProcessConnector(runtime,{collection}), reconnect:false});
    check((await db.describe()).settings.timezone==='Australia/Melbourne','lost configuration');
    if (phase===0) {
      const a=await committed(db.create({path:'Samples/North bank.md',frontmatter:{title:'River',count:1},body:'First sample.\n'}));
      const ref=await committed(db.create({path:'Log.md',frontmatter:{title:'Log'},body:'See [[Samples/North bank|measurements]].\n'}));
      state.sample=a.records[0].id;
      state.log=ref.records[0].id;
      state.original=(await read(state.sample)).document;
    } else if (phase===1) {
      const a=await read(state.sample);
      check(a.document===state.original&&a.frontmatter.count===1, 'initial record changed');
      await committed(db.update(a,{patch:{count:2}}));
      const stale=await db.update(a,{patch:{count:5}});
      check(stale.receipt.conflicts?.some(c=>c.kind==='field'&&c.field==='count'), 'stale edit did not conflict');
      const fresh=await read(state.sample);
      check(fresh.frontmatter.count===2,'conflicting edit overwrote a newer count');
      await committed(db.rename(fresh,newPath,{ifRevision:fresh.revision,updateRefs:true}));
      const link=await read(state.log);
      check(link.body.includes('South bank')&&!link.body.includes('North bank')&&link.body.includes('|measurements]]'), 'reference rewrite failed');
      state.link=link.document;
      state.revision=(await read(state.sample)).revision;
    } else if (phase===2) {
      const a=await read(state.sample);
      check(a.path===newPath&&a.revision===state.revision&&a.frontmatter.count===2,'lost moved record');
      check((await read(state.log)).document===state.link,'lost rewritten link');
      await committed(db.update(a,{body:prose}));
      const page=await db.query({where:'count == 2'});
      check(page.records.length===1&&page.records[0].id===state.sample,'query after update');
      state.largeRevision=(await read(state.sample)).revision;
    } else if (phase===3) {
      const a=await read(state.sample);
      check(a.body===prose&&a.revision===state.largeRevision,'multibyte body changed across engines');
      const log=await read(state.log);
      check(log.document===state.link,'reference changed during body update');
      await committed(db.delete(log));
      check((await db.query({})).records.length===1,'deleted row still visible');
    } else if (phase===4) {
      const rows=(await db.query({})).records;
      check(rows.length===1&&rows[0].id===state.sample,'deletion lost on reopen');
      const a=await read(state.sample);
      check(a.path===newPath&&a.frontmatter.count===2&&a.body===prose,'final record mismatch');
      await committed(db.update(a,{patch:{closed:true}}));
    } else if (phase===5) {
      const a=await read(state.sample);
      check(a.frontmatter.closed===true&&a.body===prose,'last confirmed update lost');
      check((await db.query({})).records.length===1,'extra row after final reopen');
    } else {
      throw new Error('unexpected turn');
    }
    check(runtime.takeLogCalls().length===0,'local write attempted remote work');
    check(!storage.sql.needsRecovery, 'SQL host fenced');
    const requests=tracked?x.blood_requests():0;
    if (tracked) {
      check(phase===5||requests>0, 'Blood was never called');
      check(requests===x.blood_replies(), 'unpaired planner request');
    }
    state.requests+=requests;
    state.turn++;
    state.unclean=Boolean(interrupt);
    const result={phase,engine,opened:storage.opened,requests,interrupted:state.unclean};
    if (interrupt) await interrupt(result);
    return result;
  } finally {
    db?.close();
    check(await runtime.close(),'runtime did not close cleanly');
  }
}
