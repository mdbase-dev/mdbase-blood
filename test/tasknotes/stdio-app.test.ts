// The production repository, app manifest and vendored SDK all come from
// one pinned TaskNotes checkout. Only the local host is replaced.
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {expect, it, type TestContext} from 'vitest';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {NextTaskRepository} from './src/storage/next-repository';
import {openStdioFolder} from './lib/stdio.mjs';
import {board, empty, install, required, source} from './starter.mjs';
import {TaskNotesTaskModel} from "./src/domain/tasknotes-model";
import {stringify} from "yaml";

async function folder(t: TestContext) {
  const base=mkdtempSync(resolve('fieldwork-'));
  const notes=join(base,'notes');
  mkdirSync(notes);
  for(const [name,text] of Object.entries(empty))writeFileSync(join(notes,name),text);
  const read=(path:string)=>readFileSync(join(notes,path),'utf8');
  let active:(()=>Promise<void>)|undefined;
  t.onTestFinished(async()=>{
    try{await active?.();}finally{rmSync(base,{recursive:true,force:true});}
  });
  async function open(setup=false) {
    await active?.();
    const host=await openStdioFolder(sdk, notes, {
      binary:resolve('folder-host'),apply:true,stateDir:join(base,'state'),timezone:'Australia/Melbourne',
    });
    active=host.close;
    const {client}=host;
    if(setup)expect(await install(client)).toEqual(required.map(()=>'applied'));
    const repo=new NextTaskRepository(client,'Fieldwork','local',{clientOwnership:'borrowed'});
    active=async()=>{try{await repo.dispose();}finally{await host.close();}};
    await repo.initialize();
    return {repo,client,refresh:host.refresh};
  }
  return {notes,open,read,...await open(true)};
}

it('reopens the five provisions, tasks and a saved view with the same identities',async t=>{
  const {repo,open,read,client}=await folder(t);
  expect((await client.describe()).contracts).toHaveLength(11);
  const walk=await repo.create({title:'Walk the trail',due:'2027-01-29',body:'Take the blue route.'});
  const map=await repo.create({title:'Print maps',due:'2027-01-27',priority:'high'});
  await repo.createViewSource({path:board,document:source});
  expect(read(board)).toBe(source);
  expect(read(walk.path)).toContain('Take the blue route.');
  const second=await open();
  expect(await install(second.client)).toEqual(required.map(()=>'already_current'));
  expect((await second.repo.get(walk.id))?.path).toBe(walk.path);
  const view=(await second.repo.listViews()).find(d=>d.source.path===board)?.views[0];
  expect(view?.name).toBe('Fieldwork');
  const data=await second.repo.executeView(view!);
  expect(data.rows.map(row=>row.task.id)).toEqual([map.id,walk.id]);
  const updated=await second.repo.update(map.id,{title:'Print 4 maps'});
  expect(read(updated.path)).toContain('Print 4 maps');
},90000);

it('updates two tasks, records time and preserves completion and deletion on disk',async t=>{
  const {repo:r,open,read,notes}=await folder(t);
  const a=await r.create({title:'Order tent',priority:'high'});
  const b=await r.create({title:'Collect poles',status:'open'});
  const changed=await r.updateMany([a,b].map(t=>({id:t.id,input:{scheduled:'2027-02-03'}})));
  expect(changed).toHaveLength(2);
  for(const task of changed)expect(read(task.path)).toContain('2027-02-03');
  await r.startTimeTracking(a.id,'Packing list');
  const stopped=await r.stopTimeTracking(a.id);
  expect(stopped.timeEntries[0].endTime).toBeTruthy();
  expect((await r.toggle(a.id,undefined,true)).completed).toBe(true);
  expect((await r.setArchived(a.id,true)).archived).toBe(true);
  expect((await r.setArchived(a.id,false)).archived).toBe(false);
  await r.delete(b.id);
  expect(existsSync(join(notes,b.path))).toBe(false);
  const {repo}=await open();
  expect(await repo.list({status:'open'})).toEqual([]);
  const rows=await repo.list({status:'completed'});
  expect(rows.map(row=>row.id)).toEqual([a.id]);
  const saved=await repo.get(a.id);
  expect(saved?.completed).toBe(true);
  expect(saved?.timeEntries).toEqual(stopped.timeEntries);
  expect(a.revision).toBeDefined();
  await expect(repo.update(a.id,{title:'Stale title'},{expectedRevision:a.revision}))
    .rejects.toThrow('The task changed after creation.');
  expect((await repo.get(a.id))?.title).toBe('Order tent');
},90000);

it('rotates and reactivates a scratchpad across different host processes',async t=>{
  const {repo,open,read}=await folder(t);
  const first=await repo.getActiveScratchpad();
  const save=(note:typeof first,body=note.body)=>({
    id:note.id,path:note.path,revision:note.revision,baseBody:note.body,body,
  });
  const body='## Observation\n\nThe path is clear.';
  const note=await repo.saveScratchpad(save(first,body));
  const pair=await repo.startNewScratchpad(save(note));
  expect(pair.previous.id).toBe(note.id);
  const second=await open();
  expect((await second.repo.getActiveScratchpad()).id).toBe(pair.current.id);
  await second.repo.reactivateScratchpad({current:pair.current,target:pair.previous});
  const third=await open();
  const current=await third.repo.getActiveScratchpad();
  expect(first.revision).toBe('');
  expect(current.id).toBe(note.id);
  expect(current.body).toBe(body);
  expect(read(current.path)).toContain(body);
},90000);

it('refreshes an outside Markdown edit without overwriting it with a stale task',async t=>{
  const {repo,read,refresh,notes,open}=await folder(t);
  const a=await repo.create({title:'Crossing',body:'West bank.'});
  // Manual Markdown edits need not increment the app's numeric
  // counter. Its recordVersion combines the native ID and source hash.
  const original=a.recordVersion;
  expect(original).toContain('sha256:');
  const other=read(a.path).replace('West bank.','East bank.');
  expect(other).toContain('East bank.');
  writeFileSync(join(notes,a.path),other);
  await refresh();
  await repo.refresh();
  expect((await repo.get(a.id))?.body).toContain('East bank.');
  expect((await repo.get(a.id))?.recordVersion).not.toBe(original);
  await expect(repo.update(a.id,{body:'Obsolete'},{expectedRevision:original}))
    .rejects.toThrow('The task changed after creation.');
  expect(read(a.path)).toBe(other);
  const next=await open();
  expect((await next.repo.get(a.id))?.body).toContain('East bank.');
},90000);

// The following tests exercise real pack and clock behavior where the
// upstream in-memory fixture has different semantics.
it('changing an inherited default updates the projection and leaves the note bytes alone',async t=>{
  const {repo,open,read}=await folder(t);
  const a=await repo.create({title:'New schedule'});
  const before=read(a.path);
  expect(a.frontmatter.occurrence_materialization).toBe('manual');
  await repo.updateTaskModelSettings({
    defaultPriority:'high',occurrences:{defaultMaterialization:'rolling'},
  });
  expect((await repo.get(a.id))?.frontmatter.occurrence_materialization).toBe('rolling');
  expect(read(a.path)).toBe(before);
  const {repo:again}=await open();
  expect((await again.getSummary(a.id))?.occurrenceMaterialization).toBe('rolling');
  expect((await again.create({title:'After change'})).priority).toBe('high');
  expect(read(a.path)).toBe(before);
},90000);

it('uses a real host timestamp for the most recent task edit',async t=>{
  const {repo,open}=await folder(t);
  const a=await repo.create({title:'Rain'});
  const b=await repo.create({title:'Snow'});
  // The lifecycle clock is in the child process. Cross a whole second so
  // both millisecond and second precision hosts see a strict order.
  await new Promise(resolve=>setTimeout(resolve,1050));
  const changed=await repo.update(a.id,{title:'Hail'});
  expect(Date.parse(changed.updatedAt)).toBeGreaterThan(Date.parse(b.updatedAt));
  const {repo:again}=await open();
  expect((await again.list({status:'all'})).map(task=>task.id)).toEqual([a.id,b.id]);
},90000);

it('the installed task pack records a skipped occurrence on both notes',async t=>{
  const {repo,open}=await folder(t);
  const date='2027-01-06';
  const parent=await repo.create({
    title:'Walk',scheduled:date,recurrence:'FREQ=DAILY;INTERVAL=1;DTSTART=20270106',
  });
  const child=await repo.materializeOccurrence(parent.id,date);
  expect(child.created).toBe(true);
  await repo.skip(child.task.id,date);
  const {repo:again}=await open();
  expect((await again.get(parent.id))?.skippedInstances).toContain(date);
  expect((await again.get(child.task.id))?.status).toBe('cancelled');
},90000);

it('an unlisted status stays readable and a rejected edit has a definite outcome',async t=>{
  const {repo,notes,read,refresh,open}=await folder(t);
  const model=new TaskNotesTaskModel();
  const task=model.create({title:'Captured elsewhere'},{
    id:crypto.randomUUID(),now:'2026-07-22T00:00:00.000Z',
  });
  const source='---\n'+stringify({...task.frontmatter,status:'inbox'},{lineWidth:0})+'---\n'+(task.body??'');
  mkdirSync(dirname(join(notes,task.path)),{recursive:true});
  writeFileSync(join(notes,task.path),source);
  await refresh();
  await repo.refresh();
  expect((await repo.get(task.id))?.status).toBe('inbox');
  await expect(repo.update(task.id,{title:'Invalid edit'}))
    .rejects.toMatchObject({code:'invalid_record'});
  expect(read(task.path)).toBe(source);
  const {repo:again}=await open();
  expect((await again.get(task.id))?.title).toBe('Captured elsewhere');
  const saved=await again.update(task.id,{title:'Corrected',status:'open'});
  expect(saved.title).toBe('Corrected');
  expect(saved.status).toBe('open');
},90000);
