// Opt-in, read-only integration against the mdbase project's 20260224
// synthetic collection. Only in-memory snapshots ever leave this function.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine,wasmEngine,wasmSessions,openNativeSession,openDirectory,migrationPlan,nextFiles,stringify} from '../lib/node.mjs';
import {rustBatch,instant,seed,comparable,withRevisions} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const dir=process.env.MDBASE_TEST_VAULT||'../mdbase-test-vault';
const summary=JSON.parse(readFileSync(join(dir,'VAULT_SUMMARY.json')));
assert.deepEqual([summary.seed,summary.total_content_notes,summary.type_files],[20260224,10000,17]);
const module=await WebAssembly.compile(readFileSync(binary+'.wasm'));
const wasm=await wasmEngine(module),native=nativeEngine(binary);
const snapshot=openDirectory(native,dir).files;
const records=Object.keys(snapshot).sort().filter(p=>p.endsWith('.md')&&!p.startsWith('_types/'));
assert.equal(records.length,10000);
console.log('Read',records.length,'Markdown records in',Object.keys(summary.counts).length,'categories');
function migrate(source,options){
  const plan=migrationPlan(native,source,options);
  const peer=migrationPlan(wasm,source,options);
  assert.deepEqual(peer,plan);
  return plan;
}
const blocked=migrate(snapshot,{});
assert.equal(blocked.valid,false);
assert.equal(blocked.report.unsupported.length,16);
assert.deepEqual(blocked.changes,{});
assert.ok(blocked.report.unsupported.every(row=>row.field==='zettelid'));
assert.deepEqual(blocked.report.incompatible_records,[]);
const replace_random='uuid';
const review=migrate(snapshot,{replace_random});
assert.ok(review.valid,JSON.stringify(review.error));
assert.equal(review.report.records_checked,10000);
assert.deepEqual(review.report.incompatible_records,[]);
assert.equal(review.report.warnings.filter(w=>w.code==='random_generator_replaced').length,16);
const upgrade=migrate(snapshot,{mode:'apply',review,replace_random});
const files=nextFiles(snapshot,upgrade);
assert.equal(Object.keys(upgrade.changes).length,19);
for(const path of records)assert.equal(files[path],snapshot[path],path);
const restore=migrate(files,{mode:'restore',review});
const roundtrip=nextFiles(files,restore);
assert.equal(Object.keys(restore.changes).length,18);
const backup=review.confirmation.backup_path;
assert.equal(typeof roundtrip[backup],'string');
delete roundtrip[backup];
assert.deepEqual({...roundtrip},{...snapshot});
console.log('Verified both targets, 16 generator choices, 18 changes, one retained backup, all note bytes unchanged');
const clock={instant};
const path='tasks/tsk-000001.md';
const select=['file.path','id','title','priority','status','reviewer'];
const order_by=[{field:'file.path',direction:'asc'}];
const task=(where,more={})=>({op:'query',clock,types:['task'],limit:12,order_by,select,...where?{where}:{},...more});
const lookup=id=>task('id == "'+id+'"');
const queries=[
  ...Object.keys(summary.counts).map(name=>task('',{types:[name],select:['file.path','type'],limit:3})),
  ...[1,302,900,1001,2304,3797,4200,4201].map(n=>lookup('tsk-'+String(n).padStart(6,'0'))),
  task('file.path == "'+path+'"'),
  task('reviewer == null && priority == "urgent"'),
  task('assignee == "[[people/person-0074]]" && status != "done"'),
  task('context.lane == "done" && timeEstimate > 160'),
  task('status == "open" && due < today()',{order_by:[{field:'due'},...order_by]}),
  task('"frontend" in tags && size(dependsOn) > 0'),
  task('status == "done"',{group_by:[{field:'priority'}],summaries:[{function:'sum',field:'timeEstimate'}]}),
  task('file.hasLink("[[projects/prj-0056]]")'),
  task('title.contains("Migration")',{order_by:[{field:'timeLogged',direction:'desc'},...order_by]})
];
const create={op:'create',path:'tasks/port.md',frontmatter:{id:'tsk-port',title:'New entry',type:'task'},clock,seed};
const update={op:'update',path,patch:{status:'in-progress',title:'An edited task'},clock,seed};
const get=[{op:'read',path},{op:'validate',path}];
const opts={now:()=>instant,seed:()=>seed};
const guest=await wasmSessions(module);
const sessions=[await openNativeSession(files,{...opts,executable:binary}),await guest(files,opts)];
const profile='x-blood-candidates';
let ops=0,lookups=0,examined=0,recordCount=10000;
function diff(label,actual,want){
  if(isDeepStrictEqual(actual,want))return;
  const shown=stringify({actual,want});
  console.error(label,shown.slice(0,350),shown.slice(-360));
  assert.deepEqual(actual,want,label);
}
async function run(actions){
  const [expected]=rustBatch([{op:'collection',files,operations:actions}]);
  const withCounts=actions.map(x=>x.op==='query'?{...x,[profile]:true}:x);
  const plan=await sessions[0].plan(withCounts);
  assert.deepEqual(await sessions[1].plan(withCounts),plan);
  assert.equal(expected.results.length,actions.length);
  assert.equal(plan.results.length,actions.length);
  for(const [i,operation] of actions.entries()){
    const row=plan.results[i],reference=expected.results[i];
    const label=operation.op+' '+(operation.where||operation.path||operation.types);
    if(operation.op==='query'){
      const count=row.meta?.[profile];
      if(count){
        if(operation.where?.startsWith('id ==')){
          assert.ok(count.indexed,label);
          assert.ok(count.evaluated<=1,label);
          examined+=count.evaluated;
          lookups++;
        }
        delete row.meta[profile];
      }
    }
    if(operation.op==='validate')Object.assign(reference,{...expected.results[i-1],...reference});
    diff(label,comparable(row,operation.op),comparable(withRevisions(reference),operation.op));
    assert.equal(row.valid,true,label+' '+JSON.stringify(row.error));
    if(i<15&&recordCount===10000&&actions===queries)assert.equal(row.meta.total_count,summary.counts[operation.types[0]],label);
    ops++;
  }
  return plan;
}
try{
  await run(queries);
  await run(get);
  for(const operation of [create,update]){
    const plan=await run([operation]);
    const result=plan.results[0];
    const text=result.document;
    assert.deepEqual(plan.changes,{[operation.path]:text});
    if(operation===create){
      assert.match(result.frontmatter.zettelid,/^[a-f0-9-]{36}$/);
      recordCount++;
    }
    const changed=await sessions[0].sync(plan.changes);
    assert.deepEqual(await sessions[1].sync(plan.changes),changed);
    assert.equal(changed.valid,true);
    Object.assign(files,plan.changes);
    await run([lookup('tsk-port'),lookup('tsk-000001'),task('title == "An edited task"')]);
  }
  assert.ok(lookups>=12);
  console.log(ops,'operations match Connect,',lookups,'indexed id queries evaluated',examined,'records');
}finally{
  for(const db of sessions)await db.close();
}
