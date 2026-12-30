// Production Editor modules against a real SDK connection. The second
// writer in these tests is a filesystem write outside the host process.
import {i18n} from '@lingui/core';
import {expect,it,vi} from 'vitest';
import {NextEditorRecords} from './src/next-editor-records';
import {NativeNoteObservation} from './src/native-note-observation';
import {folderFixture} from './stdio-fixture.mjs';

i18n.loadAndActivate({locale:'en',messages:{}});
const path='notes/plan.md';
const source='---\ntitle: Plan\nstatus: open\n---\nOriginal body\n';
const files={'mdbase.yaml':'spec_version: "0.3.0"\n',[path]:source,'links.md':'See [[notes/plan|Plan]].\n'};

async function open(t,extra={}){
  const cleanup=[];
  const f=folderFixture({after:fn=>cleanup.push(fn)},{...files,...extra});
  t.onTestFinished(async()=>{for(const fn of cleanup.reverse())await fn()});
  const host=await f.open({apply:true});
  const {client}=host;
  const editor=new NextEditorRecords(client);
  cleanup.push(()=>editor.dispose());
  return {f,host,client,editor,observe:async()=>{
    const watcher=new NativeNoteObservation(client);
    cleanup.push(()=>watcher.close());
    expect(await watcher.ready).toEqual({ok:true});
    return watcher;
  }};
}

it('saves from the editor, repairs a referring note and reopens the renamed document by ID',async t=>{
  const {f,host,editor}=await open(t);
  const base=await editor.read(path);
  expect(base.document).toBe(source);
  const saved=await editor.update(base,{patch:{status:'done'},body:'Changed body\n'});
  expect(f.read(path)).toBe(saved.document);
  expect(saved.frontmatter.status).toBe('done');
  expect(saved.body).toBe('Changed body\n');
  await editor.preflightRename(saved,'notes/moved.md');
  expect(f.read('links.md')).toContain('notes/plan');
  const moved=await editor.rename(saved,'notes/moved.md');
  expect(moved.id).toBe(base.id);
  expect(f.read('links.md')).toContain('notes/moved|Plan');
  expect(editor.pendingMutations()).toEqual([]);
  editor.dispose();
  await host.close();
  const again=new NextEditorRecords((await f.open()).client);
  try{
    const seen=await again.read(path,base.id);
    expect(seen.path).toBe(moved.path);
    expect(seen.document).toBe(saved.document);
  }finally{again.dispose()}
});

it('creates, deletes, restores twice and duplicates without losing record identity',async t=>{
  const {f,editor,client}=await open(t);
  const created=await editor.create({title:'Heading',body:'Text',path:'notes/new.md',properties:{}});
  expect(created.body).toContain('# Heading');
  const recordId=await editor.delete(created,created.revision);
  expect(await client.find(recordId)).toBeNull();
  const deleted={...created,recordId,restoreIntent:crypto.randomUUID()};
  const restored=await editor.restore(deleted);
  expect(restored.id).toBe(recordId);
  expect((await editor.restore(deleted)).id).toBe(recordId);
  expect(f.read(created.path)).toBe(created.document);
  const copy=await editor.duplicate(restored,'notes/copy.md',crypto.randomUUID());
  expect(copy.id).not.toBe(restored.id);
  expect(f.read(copy.path)).toBe(restored.document);
});

it('refuses an outside edit during an editor batch without partially replacing the other note',async t=>{
  const {f,host,editor}=await open(t);
  const make=base=>({id:base.id,path:base.path,revision:base.revision,document:'Updated\n'});
  const changes=[make(await editor.read(path)),make(await editor.read('links.md'))];
  f.write('links.md','Externally edited\n');
  await expect(editor.updateDocuments(changes)).rejects.toThrow();
  expect(f.read(path)).toBe(source);
  expect(f.read('links.md')).toBe('Externally edited\n');
  await host.refresh();
  const replacements=[changes[0],make(await editor.read('links.md'))];
  const saved=await editor.updateDocuments(replacements);
  expect(saved.map(r=>r.document)).toEqual(['Updated\n','Updated\n']);
  for(const r of saved)expect(f.read(r.path)).toBe(r.document);
});

it('watches a three-page inventory and sees a real outside edit and a new path',async t=>{
  const more=Object.fromEntries(Array.from({length:1000},(_,i)=>['more/'+i+'.md','Text '+i]));
  const {f,observe}=await open(t,more);
  const w=await observe();
  const records=()=>w.getSnapshot().records;
  const note=()=>records().find(r=>r.path===path);
  expect(records()).toHaveLength(1002);
  const id=note().id;
  expect(await w.hydrate([id])).toEqual({ok:true});
  expect(note().body).toBe('Original body\n');
  f.write(path,source.replace('Plan','Replanned'));
  f.write('deep/added.md','Hello there\n');
  await vi.waitFor(()=>{
    expect(records()).toHaveLength(1003);
    expect(note().id).toBe(id);
    expect(note().frontmatter.title).toBe('Replanned');
  },{timeout:10000});
  expect(await w.hydrate()).toEqual({ok:true});
  expect(records().find(r=>r.path==='deep/added.md').body).toBe('Hello there\n');
  expect(new Set(records().map(r=>r.id)).size).toBe(1003);
});

it('replays an editor create after a lost reply before applying edits made to the form',async t=>{
  const {f,editor,client}=await open(t);
  const real=client.create.bind(client);
  const create=vi.spyOn(client,'create').mockImplementationOnce(async (input,options)=>{
    const result=await real(input,options);
    await result.published;
    throw new Error('Lost editor reply');
  });
  const id=crypto.randomUUID();
  const draft={id,title:'Draft',titleField:'title',path:'notes/draft.md',body:'first',
    properties:{title:'Draft',abandoned:true}};
  try{
    await expect(editor.create(draft)).rejects.toThrow('Lost editor reply');
    expect(f.read(draft.path)).toContain('first');
    const path='notes/final.md';
    const saved=await editor.create({...draft,path,title:'Final',properties:{title:'Final'},body:'edited'});
    expect(saved.id).toBe(id);
    expect(saved.path).toBe(path);
    expect(saved.body).toBe('edited');
    expect(saved.frontmatter).toEqual({title:'Final'});
    expect(()=>f.read(draft.path)).toThrow();
    expect(f.read(path)).toBe(saved.document);
    expect((await client.query({})).records).toHaveLength(3);
  }finally{create.mockRestore()}
});
