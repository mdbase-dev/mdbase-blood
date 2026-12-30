// Run with "node examples/local.mjs [native|wasm|standalone]". All edits happen in
// one fresh disposable folder under the working directory.
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Collection} from 'mdbase-blood/local';

const backend=process.argv[2]??'wasm';
const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||process.cwd(),'mdbase-demo-'));
let db;
try {
  db=await Collection.init(root,{name:'Field notes',timezone:'UTC'},{backend});
  mkdirSync(join(root,'_mdbase/types'),{recursive:true});
  copyFileSync(new URL('./tasks/_types/task.md',import.meta.url),join(root,'_mdbase/types/task.md'));
  await db.rescan();
  assert.deepEqual(await db.types(),['task']);

  const [task,plan]=await db.batch([
    {op:'create',path:'Tasks/Print maps.md',
      frontmatter:{type:'task',title:'Print maps',status:'open'},body:'Bring two copies.\n'},
    {op:'create',path:'Plan.md',body:'Before we leave, [[Tasks/Print maps]].\n'},
  ]);
  const {cursor}=await db.changes();
  const open=await db.query({types:['task'],where:'status == "open"',include_body:true});
  assert.equal(open.records[0].id,task.id);
  console.log('Open task',open.records[0].frontmatter.title);
  await db.rename(task,'Tasks/Print survey maps.md',{updateRefs:true,ifRevision:task.revision});
  const changes=await db.changes(cursor);
  assert.deepEqual(changes.changes.map(row=>row.path).sort(),[plan.path,'Tasks/Print survey maps.md']);
  const linked=await db.get(plan);
  assert.match(linked.body,/Print survey maps/);
  console.log('Updated link',linked.body.trim());

  // Simulate an outside editor racing our save. Both versions survive.
  const outside='The guide has maps.\n';
  const inside='Pick up maps from the library.\n';
  writeFileSync(join(root,plan.path),outside);
  await db.update(linked,{body:inside,ifRevision:linked.revision});
  assert.equal(readFileSync(join(root,plan.path),'utf8'),outside);
  assert.equal((await db.get(plan)).body,inside);
  await db.close();

  const other=backend==='wasm'?'native':'wasm';
  db=await Collection.open(root,{backend:other});
  const [hold]=await db.holds();
  assert.equal(hold.id,plan.id);
  await db.resolveHold(hold.id,{how:'use',text:'The guide has maps. Get spares at the library.\n'});
  assert.equal((await db.holds()).length,0);
  assert.equal((await db.get(task)).path,'Tasks/Print survey maps.md');
  const result=readFileSync(join(root,plan.path),'utf8');
  assert.equal(result,await db.document(plan));
  console.log('Resolved after reopening',result.trim());
} finally {
  try { await db?.close(); }
  finally { rmSync(root,{recursive:true,force:true}); }
}
