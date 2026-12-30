import {readFileSync} from 'node:fs';
import {afterEach,expect,it} from 'vitest';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {NextTaskRepository} from './src/storage/next-repository';
import {openWasmSession} from './lib/session.mjs';
import {replicaFactory} from './lib/replica-session.mjs';
import {wasmEngine} from './lib/engine.mjs';
import {MemoryFileStore,openSdkHost} from './lib/sdk.mjs';
import {install,plans,required,empty,board,source} from './starter.mjs';

const disposals:Array<()=>Promise<void>>=[];
afterEach(async()=>{
  for(const dispose of disposals.splice(0).reverse())await dispose();
});
const module=await WebAssembly.compile(readFileSync('engine.wasm'));
const engine=await wasmEngine(module);
const sessions=replicaFactory((files,options)=>openWasmSession(module,files,options));
const collection=sdk.uuidv7(),objects=new MemoryFileStore();

async function connect(initial={files:empty}){
  const peer=await sessions.openReplica({collection,device:sdk.uuidv7(),initial});
  disposals.push(()=>peer.close());
  const log=await sessions.openReplicaLog({collection,initial});
  disposals.push(()=>log.close());
  const host=await openSdkHost(sdk,engine,peer,{log,files:objects,rooms:true});
  disposals.push(()=>host.close());
  const client=await host.client();
  disposals.push(()=>client.close());
  const repository=new NextTaskRepository(client,'Fieldwork','local',{clientOwnership:'borrowed'});
  disposals.push(async()=>{await repository.dispose();});
  return {peer,log,client,host,repository,engine};
}

it('installs the real application manifest, creates tasks and reads a saved view through TaskNotes',async()=>{
  const {client,repository,log,peer,host}=await connect();
  expect(await install(client)).toEqual(required.map(()=>'applied'));
  expect(log.head.seq).toBe(5);
  const catalog=await client.describe();
  expect(catalog.types.map(t=>t.name)).toContain('task');
  expect(catalog.contracts?.length).toBe(11);
  await repository.initialize();
  expect(await repository.list()).toEqual([]);
  const walk=await repository.create({title:'Walk the trail',due:'2027-01-29',body:'Take the blue route.'});
  const map=await repository.create({title:'Print maps',due:'2027-01-27',priority:'high'});
  expect((await repository.get(walk.id))?.body).toContain('Take the blue route.');
  expect((await repository.list()).map(t=>t.title).sort()).toEqual(['Print maps','Walk the trail']);
  const result=await repository.createViewSource({path:board,document:source});
  expect(result.path).toBe(board);
  const entries=await repository.listViews();
  const view=entries.find(d=>d.source.path===board)?.views[0];
  expect(view?.name).toBe('Fieldwork');
  const data=await repository.executeView(view!);
  expect(data.rows.map(row=>row.task.title)).toEqual(['Print maps','Walk the trail']);
  expect((await repository.readViewSource(board)).document).toBe(source);
  await repository.update(map.id,{title:'Print 4 maps'});
  expect((await repository.get(map.id))?.title).toBe('Print 4 maps');
  await host.sync();
  expect(peer.pending).toBe(0);
  expect(log.head.seq).toBeGreaterThanOrEqual(9);
},90000);

async function opened(){
  const session=await connect();
  await install(session.client);
  await session.repository.initialize();
  return session;
}

it('performs a batch reschedule, completion, archiving, restoration and deletion',async()=>{
  const {repository:r,host,log}=await opened();
  const a=await r.create({title:'Order tent',priority:'high'});
  const b=await r.create({title:'Collect poles',status:'open'});
  const before=log.head.seq;
  const changed=await r.updateMany([a,b].map(t=>({id:t.id,input:{scheduled:'2027-02-03'}})));
  expect(changed).toHaveLength(2);
  expect(changed.every(t=>t.scheduled==='2027-02-03')).toBe(true);
  await host.sync();
  expect(log.head.seq).toBeGreaterThan(before);
  expect((await r.toggle(a.id,undefined,true)).completed).toBe(true);
  expect((await r.setArchived(a.id,true)).archived).toBe(true);
  expect((await r.setArchived(a.id,false)).archived).toBe(false);
  expect((await r.toggle(a.id,undefined,false)).completed).toBe(false);
  await r.delete(b.id);
  expect((await r.list()).map(x=>x.id)).toEqual([a.id]);
},60000);

it('rotates a scratch note, reactivates its predecessor, and reads pinned history',async()=>{
  const {repository:r}=await opened();
  const first=await r.getActiveScratchpad();
  const save=(doc,body=doc.body)=>({
    id:doc.id,path:doc.path,revision:doc.revision,baseBody:doc.body,body,
  });
  const body='## Station 3\n\nTrack above the river is still clear.';
  const note=await r.saveScratchpad(save(first,body));
  expect(note.body).toBe(body);
  const next=await r.startNewScratchpad(save(note));
  expect(next.previous).toMatchObject({state:'converted',body,id:note.id});
  expect(next.current.id).not.toBe(note.id);
  await r.reactivateScratchpad({current:next.current,target:next.previous});
  expect((await r.getActiveScratchpad()).body).toBe(body);
  expect((await r.getScratchpad(note.id))?.body).toBe(body);
},60000);

it('preserves recorded time on task edits and drops a refused stale revision',async()=>{
  const {repository:r,log,host}=await opened();
  const orig=await r.create({title:'Measure river depth',body:'First gauge.'});
  const running=await r.startTimeTracking(orig.id,'First reading');
  expect(running.timeEntries.length).toBe(1);
  const stopped=await r.stopTimeTracking(orig.id);
  expect(stopped.timeEntries[0].endTime).toBeTruthy();
  const fresh=await r.update(orig.id,{title:'Read gauge twice'});
  expect(fresh.timeEntries).toEqual(stopped.timeEntries);
  await host.sync();
  const before=log.head.seq;
  expect(orig.revision).toBeDefined();
  await expect(r.update(orig.id,{title:'Stale edit'},{expectedRevision:orig.revision})).rejects.toBeDefined();
  await host.sync();
  expect(log.head.seq).toBe(before);
  expect((await r.get(orig.id)).title).toBe('Read gauge twice');
},60000);

it('stages all five reviewed plans in order without touching the real device',async()=>{
  const session=await connect({files:{}});
  const {client,peer,log,repository}=session;
  const saved=await peer.serialize();
  const checked=await plans(session);
  expect(checked.map(p=>p.status)).toEqual(required.map(()=>'install'));
  expect(await peer.serialize()).toBe(saved);
  expect(log.head.seq).toBe(0);
  expect(await install(client,checked)).toEqual(required.map(()=>'applied'));
  expect(log.head.seq).toBe(5);
  const again=await plans(session);
  expect(again.map(p=>p.status)).toEqual(required.map(()=>'current'));
  expect(log.head.seq).toBe(5);
  await repository.initialize();
  const task=await repository.create({title:'Draw the downstream station'});
  expect((await repository.get(task.id)).title).toBe('Draw the downstream station');
},60000);

it('a real change between review and approval invalidates a staged sequence',async()=>{
  const session=await connect();
  const {client,log,peer}=session;
  const checked=await plans(session);
  const after=await client.typePacks.plan(required[1],{installedBy:'another-device'});
  await client.typePacks.apply(after,{wait:'confirmed'});
  const saved=await peer.serialize();
  await expect(install(client,checked)).rejects.toMatchObject({reason:'concurrent_modification'});
  expect(await peer.serialize()).toBe(saved);
  expect(log.head.seq).toBe(1);
},60000);
