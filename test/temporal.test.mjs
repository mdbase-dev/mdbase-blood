import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openSession} from '../lib/node.mjs';

const local = {type:'string',format:'local-date-time'};
const offset = {type:'string',format:'date-time'};
const at = {anyOf:[offset,local]};
const schema = {
  type:'object',
  properties:{at, reminder:local, 'a/b~c':{type:'array',items:local}, 'clock.value':local},
};
const definition = ['---','kind: mdbase.type','name: event','version: 1',
  'match: { path_glob: "events/**/*.md" }',
  'schema:','  dialect: json-schema-2020-12','  value: '+JSON.stringify(schema),
  'collection:','  read_defaults: {reminder: "2026-03-08T02:15"}','---',''].join('\n');
const early = 'events/evening.md';
const late = 'events/morning.md';
const config = tz=>'spec_version: "0.3.0"\n'+(tz?'settings: {timezone: '+tz+'}\n':'');
const files = {
  'mdbase.yaml':config(''), '_types/event.md':definition,
  [early]:'---\nat: "2026-11-01T01:30"\na/b~c: ["2026-03-08T02:30"]\nclock.value: "2026-11-01T01:05"\n---\n',
  [late]:'---\nat: "2026-11-01T06:00:00Z"\n---\n'
};

for(const backend of ['native','wasm']) test(backend+' resolves times in the collection timezone and reopens after a settings edit',async t=>{
  const db = await openSession(files,{backend});
  t.after(()=>db.close());
  const query = {order_by:[{field:'at'}],select:['at'],timezone:'Asia/Kathmandu'};
  const before = await db.read(early);
  assert.deepEqual(before.diagnostics.map(d=>[d.code,d.severity,d.field]),['at','a~1b~0c/0','clock.value','reminder']
    .map(field=>['timezone_required','warning',field]));
  assert.equal(before.frontmatter.reminder,undefined);
  assert.equal(before.effective_frontmatter.reminder,'2026-03-08T02:15');
  assert.deepEqual((await db.query(query)).paths,[late,early]);
  const update = async zone=>db.sync({'mdbase.yaml':config(zone)},{ifVersion:db.version});
  assert.equal((await update('America/New_York')).valid,true);
  const localPage = await db.query(query);
  assert.deepEqual(localPage.paths,[early,late]);
  assert.equal(localPage.results[0].values.at,'2026-11-01T01:30');
  const where = 'at == timestamp("2026-11-01T05:30:00Z") && reminder == timestamp("2026-03-08T07:15:00Z")';
  assert.deepEqual((await db.query({where,timezone:'UTC'})).paths,[early]);
  const after = await db.read(early);
  assert.deepEqual(after.diagnostics,[]);
  assert.equal(after.revision,before.revision);
  assert.equal(after.document,files[early]);

  const {version} = db;
  assert.equal((await update('Unknown/missing')).valid,false);
  assert.equal(db.version,version);
  assert.deepEqual((await db.query(query)).paths,[early,late]);
  assert.equal((await update('Unknown/Missing')).valid,true);
  assert.deepEqual((await db.query(query)).paths,[late,early]);
  assert.equal((await db.read(early)).revision,before.revision);
  assert.equal((await db.read(early)).document,files[early]);
  assert.equal((await update('')).valid,true);
  assert.deepEqual((await db.query(query)).paths,[late,early]);
  assert.deepEqual(await db.snapshot(),files);
});
