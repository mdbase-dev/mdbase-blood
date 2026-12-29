import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession, wasmSessions, nextFiles} from '../lib/node.mjs';

const executable = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const wasm = await wasmSessions(readFileSync(executable+'.wasm'));
const now = ()=>'2026-07-19T10:30:00Z';
const config = 'spec_version: 0.3.0\nsettings: {id_field: id, exclude: ["temp/**"]}\n';
const schema = [
  '---','kind: mdbase.type','name: note','version: 1',
  'schema: {dialect: json-schema-2020-12, value: {type: object, properties: {title: {type: string}}}}',
  'collection:', '  read_defaults: {priority: 3}',
  '  path:', '    pattern: "notes/{title}.md"', '    fields: [title]','---','',
].join('\n');
const contract = '---\nkind: mdbase.contract\ncontract_type: record\nid: demo.note\nversion: 1.0.0\nrecord_schema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
const note = '---\ntype: note\nid: a\nstatus: open\ntags: [red, blue]\n---\nOne';
const files = {'mdbase.yaml':config,'_types/note.md':schema,'notes/One.md':note};
const project = events=>events.map(({kind,path})=>[kind,path]);

for (const [backend,start] of Object.entries({
  native:files=>openNativeSession(files,{executable,now}),wasm:files=>wasm(files,{now})
})) {
  test(backend+' emits effective frontmatter and persisted fields after an atomic observation', async t=>{
    const db = await start(files);
    t.after(()=>db.close());
    const seen = new Set();
    async function observe(delta) {
      const result = await db.observe(delta,{ifVersion:db.version});
      assert.ok(result.valid,JSON.stringify(result));
      for (const event of result.events) {
        assert.ok(event.id && !seen.has(event.id));
        seen.add(event.id);
        assert.equal(event.observed_at,now());
        if (event.frontmatter) assert.deepEqual(event.frontmatter,(await db.read(event.path)).effective_frontmatter);
      }
      return result.events;
    }
    assert.deepEqual((await db.query({where:'status == "open"',limit:5})).paths,['notes/One.md']);
    const body = await observe({'notes/One.md':note+' body only'});
    assert.deepEqual(project(body),[['record_modified','notes/One.md']]);
    assert.deepEqual(body[0].changed_fields,[]);
    assert.deepEqual(body[0].frontmatter,{type:'note',title:'One',priority:3,status:'open',id:'a',tags:['red','blue']});
    const done = note.replace('open','done').replace('tags: [red, blue]','extra: null');
    const edited = await observe({'notes/One.md':done});
    assert.deepEqual(edited[0].changed_fields,['extra','status','tags']);
    assert.deepEqual((await db.query({where:'status == "open"',limit:5})).paths,[]);
    const version = db.version;
    assert.deepEqual(await observe({'notes/One.md':done}),[]);
    assert.equal(db.version,version);
    const moved = await observe({'notes/One.md':null,'notes/Two.md':done});
    assert.deepEqual(project(moved),[['record_renamed','notes/Two.md'],['record_modified','notes/Two.md']]);
    assert.equal(moved[0].previous_path,'notes/One.md');
    assert.deepEqual(moved[1].changed_fields,['title']);
    assert.equal(moved[1].frontmatter.title,'Two');
    const related = await observe({'notes/Two.md':null,'notes/Three.md':note});
    assert.deepEqual(related[1].changed_fields,['extra','status','tags','title']);
    const separate = await observe({'notes/Three.md':null,'notes/Four.md':note.replace('id: a','id: b')});
    assert.deepEqual(project(separate),[['record_deleted','notes/Three.md'],['record_created','notes/Four.md']]);
    const before = db.version;
    assert.equal((await db.observe({'notes/Four.md':null},{ifVersion:before-1})).valid,false);
    const bad = await db.observe({'mdbase.yaml':'spec_version: broken','notes/Four.md':null});
    assert.equal(bad.valid,false);
    assert.ok(!bad.events);
    assert.equal(before,db.version);
    assert.equal((await db.read('notes/Four.md')).frontmatter.id,'b');
    assert.deepEqual(await observe({'temp/skip.md':'ignored','sub/mdbase.yaml':'','sub/private.md':'ignored'}),[]);
    assert.deepEqual(project(await observe({'sub/mdbase.yaml':null})),[['record_created','sub/private.md']]);
    assert.deepEqual(project(await observe({'sub/mdbase.yaml':''})),[['record_deleted','sub/private.md']]);
    const catalog = await observe({
      'mdbase.yaml': config.replace('temp/**','unused/**'),
      '_types/note.md':schema.replace('priority: 3','priority: 4'),
      '_contracts/note.md':contract, 'mdbase.lock.yaml':'{}', 'schemas/extra.json':'{}',
    });
    assert.deepEqual(project(catalog),[
      ['contract_changed','_contracts/note.md'],['type_changed','_types/note.md'],
      ['lock_changed','mdbase.lock.yaml'],['config_changed','mdbase.yaml'],
      ['schema_changed','schemas/extra.json'],['record_created','temp/skip.md'],
    ]);
    assert.equal((await db.read('notes/Four.md')).effective_frontmatter.priority,4);
  });

  test(backend+' matches device identities and orders multi-record notifications deterministically',async t=>{
    const original = {'a.md':'A\nB\nC\nD\n','b.md':'shared','z.md':'shared'};
    const db = await start(original);
    t.after(()=>db.close());
    const changes = {'z.md':null,'a.md':null,'b.md':null,'e.md':'shared','d.md':'shared','c.md':'A\nB\nC\nE\n'};
    const result = await db.observe(changes,{previousIds:{'a.md':'2:345'},fileIds:{'c.md':'2:345'}});
    assert.ok(result.valid,JSON.stringify(result));
    assert.deepEqual(project(result.events),[
      ['record_renamed','c.md'],['record_modified','c.md'],
      ['record_renamed','d.md'],['record_renamed','e.md'],
    ]);
    assert.deepEqual(result.events.filter(x=>x.previous_path).map(x=>x.previous_path),['a.md','b.md','z.md']);
    assert.deepEqual(await db.snapshot(),{...nextFiles(original,{valid:true,changes})});
    const before = db.version;
    assert.deepEqual((await db.observe(changes)).events,[]);
    assert.equal(db.version,before);
  });
}
