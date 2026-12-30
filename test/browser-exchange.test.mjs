import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
import {wasmReplicas} from 'mdbase-blood/replica-session';
import {hostedReplicas} from '../lib/saved-replica.mjs';
import {createExchange,expedition} from '../examples/browser/exchange/workspace.mjs';
import {savedFixture} from './browser-store.mjs';

const path='Tasks/Print maps.md';
const options=expedition(Object.fromEntries([path,'_types/task.md','mdbase.yaml']
  .map(k=>[k,readFileSync('examples/tasks/'+k,'utf8')])));
const which=process.env.MDBASE_DEV?'dev':'mdbase';
const wasm=await wasmReplicas(readFileSync('build/'+which+'.wasm'));
const native={backend:'native',executable:'build/'+which};
function sandbox(t){
  const {store,state}=savedFixture(t,adapter=>hostedReplicas(wasm,adapter));
  async function open(){
    const run=await createExchange(wasm,hostedReplicas(wasm,store),options);
    t.after(()=>run('close'));
    const view=()=>run('snapshot');
    const call=async (kind,args)=>run(kind,{at:(await view()).at,...args});
    return {run,view,call,sync:()=>call('sync',{name:'both'}),
      archive:async name=>(await call('export',{name})).text};
  }
  return {open,state,store};
}
test('two offline edits, interrupted delivery, restart, backlink rewrite and no duplicate',async t=>{
  const {open}=sandbox(t);
  const a=await open();
  assert((await a.view()).together);
  await a.call('scenario',{example:'move'});
  const local=await a.view();
  assert.equal(local.field.title,'Print creek map');
  assert.equal(local.desk.path,'Tasks/Ridge map.md');
  assert.equal(local.field.pending,1);
  assert.equal(local.desk.pending,1);
  assert.equal(local.head.seq,0);
  assert.deepEqual(await a.call('sync',{name:'field',drop:true}),{lost:true});
  const b=await open();
  const recovered=await b.view();
  assert.equal(recovered.head.seq,1);
  assert.equal(recovered.field.head.seq,0);
  assert.equal(recovered.field.pending,1);
  assert.equal(recovered.history[0].device,'field');
  await b.call('sync',{name:'desk'});
  await b.sync();
  const v=await b.view();
  assert(v.together);
  assert.equal(v.head.seq,2);
  assert.deepEqual(v.conflicts,[]);
  assert.equal(v.field.path,local.desk.path);
  assert.equal(v.desk.title,local.field.title);
  assert.equal(v.field.document,v.desk.document);
  assert.match(v.field.document,/# Keep the paper set/);
  assert.match(v.field.backlink,/\[\[Tasks\/Ridge map\|the paper maps\]\]/);
  assert.equal(v.field.backlink,v.desk.backlink);
  assert.equal(v.field.pending,0);
  await b.sync();
  assert.deepEqual(await b.view(),v);
});

test('resolve concurrent titles from two queued proposals after replay',async t=>{
  const {open}=sandbox(t);
  const a=await open();
  await a.call('scenario',{example:'titles'});
  await a.sync();
  const {view,call,archive}=await open();
  const v=await view();
  assert(v.together);
  assert.equal(v.conflicts.length,1);
  const [{conflict:c,mutation}]=v.conflicts;
  assert.equal(c.base.value,'Print maps');
  assert.equal(c.kept.value,'Print creek map');
  assert.equal(c.lost.value,'Print ridge map');
  await call('resolve',{mutation,choices:['lost']});
  const done=await view();
  assert.equal(done.field.title,c.lost.value);
  assert.equal(done.desk.title,c.lost.value);
  assert.deepEqual(done.conflicts,[]);
  assert.equal(done.history[0].verb,'Resolve conflict');
  assert.equal(done.head.seq,3);
  assert.match(await archive('log'),/Print creek map/);
  assert.deepEqual(await (await open()).view(),done);
});

test('choose independently for conflicting task title and Markdown body, keep all later fields',async t=>{
  const {open}=sandbox(t);
  const a=await open();
  for(const name of ['field','desk'])await a.call('save',{name,doc:{title:name,body:name+' body\n',status:'open'}});
  await a.sync();
  const changed=await a.view();
  assert.equal(changed.conflicts.length,2);
  const {document,title,body}=changed.desk;
  await a.call('save',{name:'desk',doc:{title,body,status:'done'}});
  await a.sync();
  assert.notEqual((await a.view()).desk.document,document);
  await a.call('resolve',{mutation:changed.conflicts[0].mutation,choices:changed.conflicts.map(
    ({conflict:c})=>c.kind==='body'?'lost':'current')});
  const v=await a.view();
  assert(v.together);
  assert.deepEqual(v.conflicts,[]);
  assert.equal(v.field.title,'field');
  assert.equal(v.desk.body,'desk body\n');
  assert.equal(v.field.status,'done');
});

test('a stale view, a stale reset and a failed second save preserve the committed drafts',async t=>{
  const {open,store}=sandbox(t);
  const a=await open(),b=await open();
  const initial=await a.view();
  await b.call('rename',{name:'desk',filename:'Trail sheet'});
  const conflict={code:'concurrent_modification'};
  await assert.rejects(a.call('reset'),conflict);
  assert.deepEqual(await (await open()).view(),await b.view());
  await a.run('refresh');
  await assert.rejects(a.call('rename',{name:'field',at:initial.at,filename:'Route'}),conflict);
  await a.call('reset');
  await assert.rejects(b.call('reset'),conflict);
  assert.equal((await a.view()).desk.path,path);
  let writes=0;
  store.suspend=async()=>{if(++writes===2)throw Error('quota');};
  await assert.rejects(a.call('scenario',{example:'titles'}),/quota/);
  const draft=await a.view();
  assert.equal(draft.field.pending,1);
  assert.equal(draft.desk.pending,0);
  assert.deepEqual(await (await open()).view(),draft);
});

test('transfer to a native session and import one atomic log extension without erasing a queue',async t=>{
  const {open}=sandbox(t);
  const a=await open();
  await a.call('scenario',{example:'move'});
  const first=await a.archive('log');
  const field=await openReplica({...native,archive:await a.archive('field')});
  const log=await openReplicaLog({...native,archive:first});
  t.after(async()=>{await log.close();await field.close();});
  await field.sync(log);
  const edit={op:'update',id:'maps',patch:{status:'done'}};
  await field.submit('night',edit,{clock_ms:1720000000000});
  await field.sync(log);
  const text=await log.serialize();
  assert.equal((await a.call('import',{text})).appended,2);
  assert.equal((await a.view()).desk.pending,1);
  assert.equal(await a.archive('log'),text);
  const saved=await a.view();
  assert.equal((await a.call('import',{text})).appended,0);
  await assert.rejects(a.call('import',{text:first}));
  await assert.rejects(a.call('import',{text:await a.archive('desk')}),{code:'wrong_endpoint'});
  await assert.rejects(a.call('import',{text:text.replace('night','tampered')}),{code:'invalid_archive'});
  const fork=await sandbox(t).open();
  await fork.call('rename',{name:'field',filename:'Different'});
  await fork.sync();
  await assert.rejects(a.call('import',{text:await fork.archive('log')}));
  assert.deepEqual(await a.view(),saved);
  const copy=await open();
  await copy.sync();
  const after=await copy.view();
  assert.equal(after.head.seq,3);
  assert.equal(after.desk.status,'done');
  assert.equal(after.field.path,'Tasks/Ridge map.md');
  assert.equal(after.field.title,'Print creek map');
  assert(after.together);
});

test('refuse a missing title and an invalid filename before advancing storage',async t=>{
  const a=await sandbox(t).open();
  const initial=await a.view();
  await assert.rejects(a.call('save',{name:'field',doc:{...initial.field,title:'  '}}),{code:'missing_title'});
  await assert.rejects(a.call('rename',{name:'field',filename:'../out'}),{code:'invalid_filename'});
  await assert.rejects(a.call('sync',{name:'desk',drop:true}),{code:'empty_queue'});
  assert.deepEqual(initial,await a.view());
});
