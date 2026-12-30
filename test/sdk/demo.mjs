// A self-contained local SDK demo. This script is staged next to Editor's
// production thin client by scripts/sdk-tests. No account or server needed.
import * as sdk from '@mdbase-dev/sdk/thin-client';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {loadEngine} from '../../lib/node.mjs';
import {ReplicaFolder} from '../../lib/replica-folder.mjs';
import {StoredReplicaLog} from '../../lib/replica-store.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const backend=process.argv[2]??'wasm';
const engine=await loadEngine(backend);
const other=await loadEngine(backend==='wasm'?'native':'wasm');
const collection=sdk.uuidv7(),device=sdk.uuidv7();
const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','sdk-notes-'));
const source=join(root,'field'),desk=join(root,'desk');
const logPath=join(root,'log.sqlite');
const read=(path,name)=>readFileSync(join(path,name),'utf8');
const open=new Set();
function keep(handle){open.add(handle);return handle;}
async function close(handles){for(const h of handles)if(open.delete(h))await h.close();}

try{
  mkdirSync(source);mkdirSync(desk);
  writeFileSync(join(source,'Trip.md'),'---\ntitle: Trip\ndone: false\n---\nCheck the map.\n');
  writeFileSync(join(source,'Index.md'),'See [[Trip]].\n');
  const field=keep(ReplicaFolder.create(engine,source,{collection,device}));
  const initial=field.initial;
  const office=keep(ReplicaFolder.create(other,desk,{collection,initial,device:sdk.uuidv7()}));
  const localLog=keep(new StoredReplicaLog(other,logPath,{collection,initial}));
  const host=keep(await openSdkHost(sdk,engine,field,{log:localLog,online:false}));
  const client=keep(await host.client());
  const trip=await client.get({path:'Trip.md'},{include:{body:true}});
  const saved=await client.update(trip,{patch:{done:true}});
  assert.equal(saved.state,'pending');
  assert.match(read(source,'Trip.md'),/done: true/);
  assert.equal(localLog.head.seq,0);
  const mutation=saved.mutationId;
  console.log(backend,'wrote a pending edit to Trip.md while offline');
  await close([client,host,field,localLog]);

  // An ordinary editor touches the body on the other computer.
  const log=keep(StoredReplicaLog.open(engine,logPath));
  writeFileSync(join(desk,'Trip.md'),read(desk,'Trip.md').replace('Check the map.','Bring water.'));
  office.capture();
  await office.sync(log);
  assert.equal(log.head.seq,1);
  const reopened=keep(ReplicaFolder.open(other,source));
  const session=keep(await openSdkHost(sdk,other,reopened,{log,online:false}));
  const app=keep(await sdk.connect({connector:session,app:{name:'Field notes',version:'1'},reconnect:false}));
  const queue=await app.pendingWrites();
  assert.equal(queue.length,1);
  assert.equal(queue[0].receipt.mutation,mutation);
  const live=app.live({where:'done == true'},{include:{body:true}});
  await live.ready;
  assert.equal(live.records[0].state.state,'pending');
  const waiting=app.awaitReceipt(mutation,{timeoutMs:10000});
  await session.sync();
  const outcome=await waiting;
  assert.equal(outcome.seq,2);
  assert.equal(live.records[0].state.state,'confirmed');
  assert.equal(live.records[0].body,'Bring water.\n');
  assert.equal(live.records[0].id,trip.id);
  const record=live.records[0];
  const preview=await app.preflightRename(record,'Route.md');
  assert.equal(preview.rewrites[0].to,'[[Route]]');
  const renamed=await app.rename(record,'Route.md',{updateRefs:true});
  assert.equal((await renamed.confirmed).seq,3);
  assert.equal((await app.receipt(mutation)).records[0].path,'Trip.md');
  await office.sync(log);
  assert.deepEqual((await app.pendingWrites()),[]);
  assert.equal(read(desk,'Index.md'),'See [[Route]].\n');
  assert.match(read(desk,'Route.md'),/done: true/);
  assert.match(read(desk,'Route.md'),/Bring water/);
  for(const file of ['Route.md','Index.md'])assert.equal(read(source,file),read(desk,file));
  live.close();
  console.log(backend,'recovered after restart, merged the external edit, then renamed and rewrote the backlink');
  console.log(backend,'both folders agree at sequence',log.head.seq);
}finally{
  try{await close([...open].reverse());}finally{rmSync(root,{recursive:true,force:true});}
}
