// Drive the released client over stdio. Test identity within each store
// and compare physical output between stores (their UUIDs differ).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {revisionOf} from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture} from './stdio-fixture.mjs';

const type=(name,folder,links='')=>`---
kind: mdbase.type
name: ${name}
match:
  path_glob: '${folder}/*.md'
schema:
  dialect: json-schema-2020-12
  value:
    type: object
${links}---
`;
const rules=`collection:
  links:
    meta.owner: {}
    cards[].record:
      target_type: note
      validate_exists: true
    /first/0/ref: {}
    groups[].members[]: {}
`;
const file='boards/today.md';
const board=`---
title: My board
cards:
  - key: one
    record: '[[notes/a|Alpha]]'
    copy: '[[notes/a|Alpha]]'
  - key: two
    record: '[[notes/b]]'
meta:
  owner: ../notes/a.md
first:
  - ref: '[[notes/a]]'
groups:
  - members: ['[[notes/b]]', '[[notes/a]]', '[[notes/a]]']
loose:
  - unknown: '[[notes/a]]'
---
Keep \`[[notes/a]]\` verbatim.
`;
const fixture=(t,text=board,links=rules)=>folderFixture(t,{
  'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  validation: warn\n',
  '_types/board.md':type('board','boards',links),
  '_types/note.md':type('note','notes'),
  'notes/a.md':'---\ntitle: Alpha\n---\n',
  'notes/b.md':'---\ntitle: Bravo\n---\n',
  [file]:text,
});
const include={links:true,document:true};
const fields=record=>record.links.map(x=>x.field);
const labels=['/first/0/ref','cards[].record','cards[].record','groups[].members[]',
  'groups[].members[]','groups[].members[]','meta.owner'];

async function rename(t,binary,standalone=true){
  const f=fixture(t);
  const host=await f.open({apply:true,binary});
  const c=host.client;
  const a=await c.get({path:'notes/a.md'});
  const b=await c.get({path:'notes/b.md'});
  const old=await c.get({path:file},{include});
  // At the pinned revision Connect's RecordView omits outgoing links.
  // Require them on standalone Blood and check both hosts via backlinks.
  const outgoing=record=>{
    if(!standalone&&record.links===undefined)return;
    assert.deepEqual(fields(record),labels);
    assert.deepEqual(record.links.map(x=>x.resolution.target),[a.id,a.id,b.id,b.id,a.id,a.id,a.id]);
  };
  outgoing(old);
  const others=await c.backlinks(b,{include});
  assert.equal(others.backlinks.length,1);
  assert.deepEqual(fields(others.backlinks[0]),[labels[2],labels[3]]);
  const page=await c.backlinks(a,{include});
  assert.equal(page.backlinks.length,1);
  const [entry]=page.backlinks;
  assert.equal(entry.record.id,old.id);
  assert.deepEqual(fields(entry),[labels[0],labels[1],labels[4],labels[5],labels[6]]);
  const plan=await c.preflightRename(a,'notes/z.md');
  // The reference wire revision has no preflight field. The SDK
  // substitutes an empty array even when applying the rename will edit
  // multiple links. Standalone Blood provides a full preview.
  assert.equal(plan.rewrites.length,standalone?5:0);
  assert.equal(f.read(file),board);
  const move=await c.rename(a,'notes/z.md',{updateRefs:true});
  assert.equal((await move.published).published,'published');
  assert.equal((await move.confirmed).status,'applied');
  const after=f.read(file);
  assert.notEqual(after,board);
  const verify=async client=>{
    const z=await client.get({path:'notes/z.md'});
    assert.equal(z.id,a.id);
    const next=await client.get(old.id,{include});
    assert.equal(next.document,after);
    assert.equal(next.revision,revisionOf(after));
    outgoing(next);
    assert.deepEqual(next.frontmatter,{
      title:'My board',
      cards:[{key:'one',record:'[[notes/z|Alpha]]',copy:'[[notes/a|Alpha]]'},
        {key:'two',record:'[[notes/b]]'}],
      meta:{owner:'../notes/z.md'},first:[{ref:'[[notes/z]]'}],
      groups:[{members:['[[notes/b]]','[[notes/z]]','[[notes/z]]']}],
      loose:[{unknown:'[[notes/a]]'}],
    });
    assert.ok(after.endsWith('---\nKeep `[[notes/a]]` verbatim.\n'));
    assert.equal((await client.backlinks(z,{include})).backlinks[0].links.length,5);
  };
  await verify(c);
  await host.close();
  const again=await f.open({apply:true,binary});
  await verify(again.client);
  await again.close();
  return after;
}

async function invalid(t,binary){
  const f=fixture(t,board.replace('[[notes/b]]','[[notes/gone]]').replace('[[notes/a|Alpha]]','[[boards/today]]'));
  const host=await f.open({apply:true,binary});
  const [row]=await host.client.validate({refs:[{path:file}]});
  const issues=row.issues;
  assert.deepEqual(issues,[
    {code:'link_target_type_mismatch',severity:'warning',message:'`[[boards/today]]` is not a `note`',
      details:{target:file},location:'/cards/0/record',tier:'cross_record'},
    {code:'link_not_found',severity:'warning',message:'`[[notes/gone]]` does not resolve',
      location:'/cards/1/record',tier:'cross_record'},
  ]);
  await host.close();
  return issues;
}

for(const [label,exercise] of [
  ['update five nested references and keep identical undeclared strings through restart',rename],
  ['diagnose missing and mistyped targets at concrete list positions',invalid],
]){
  test(label,async t=>{
    const result=await exercise(t,binary);
    if(process.env.MDBASE_REFERENCE_STDIO)
      assert.deepEqual(result,await exercise(t,process.env.MDBASE_REFERENCE_STDIO,false));
  });
}
