// Compiled in a clean project with only the local .tgz installed.
import { Collection, migrationPlan, RecordHistory, openWasmSession, type Query, type Files } from 'mdbase-blood';
import { openReplica, openReplicaLog, loadEngine, loadTypePack, openDirectory, openHistory, openSession, recoverDirectory, watchDirectory } from 'mdbase-blood/node';
import { openIndexedSession } from 'mdbase-blood/indexed';
import { Collection as Local, MdbaseError, type Record as Note } from 'mdbase-blood/local';
import { openStdioFolder, type StdioOptions } from 'mdbase-blood/stdio';
import { RuntimeStore } from 'mdbase-blood/runtime';
import {openEmbedded,type Embedded} from 'mdbase-blood/embedded';
import { openBackup,packBackup,zipBackup,type Backup } from 'mdbase-blood/backup';
import { openBrowserReplicas, type ReplicaLibrary } from 'mdbase-blood/browser';
import { ReplicaFolder } from 'mdbase-blood/replica-folder';
import { StoredReplica, StoredReplicaLog } from 'mdbase-blood/replica-store';
import { Replica, ReplicaLog, type Transport } from 'mdbase-blood/replica';
import { openHistoryStore, type Commit } from 'mdbase-blood/store';

async function inWorker(bytes:ArrayBuffer) {
  const library:ReplicaLibrary=await openBrowserReplicas(bytes,{database:'reading'});
  try{
    await using desk=await library.create('Desk',{device:'desk',collection:'books'});
    await using log=await library.createLog('Order',{collection:'books'});
    await desk.submit('first',{op:'create',id:'a',path:'Book.md',document:'A\n'},{ifVersion:desk.info.version});
    await desk.sync(log);
    await desk.refresh();
    const {added}=await log.extend(await log.serialize(),{ifVersion:log.version});
    if(added!==0)throw Error('unexpected extension');
    const zip=await zipBackup(bytes,await packBackup(engine,log));
    if(zip[0]!==80||zip[1]!==75)throw Error('backup ZIP');
    return await desk.record('Book.md');
  }finally{library.close();}
}
void inWorker;

if((globalThis as {process?:{argv?:string[]}}).process?.argv?.includes('embedded')){
  const native:Embedded=openEmbedded();
  await using db=await native.openSession({'A.md':'Read me\n'});
  if((await db.query()).paths[0]!=='A.md')throw Error('embedded query');
  await using peer=await native.openReplica({collection:'review',device:'laptop'});
  await using service=await native.openReplicaLog({collection:'review'});
  await peer.submit('save',{op:'create',id:'report',path:'Report.md',document:'Rain\n'});
  await peer.sync(service);
  const zip=native.zipBackup(await packBackup(native.engine,service));
  if(zip[0]!==80||zip[1]!==75)throw Error('embedded ZIP');
}

{
  await using writer=await openReplica({device:'field',collection:'reports',backend:'wasm'});
  await using log=await openReplicaLog({collection:'reports',backend:'native'});
  const receipt=await writer.submit('trip',{op:'create',id:'trip',path:'Trip.md',document:'Field notes\n'},
    {ifVersion:writer.version});
  if(receipt.state!=='pending'||(await writer.sync(log)).head.seq!==1)throw Error('resident exchange');
  await using copy=await openReplica({archive:await writer.serialize(),backend:'native'});
  if((await copy.receipt('trip'))?.seq!==1||(await copy.record('Trip.md')).body!=='Field notes\n')throw Error('resident reopen');
}

const store=await openHistoryStore('durable.sqlite',{initial:{files:{'A.md':'entry\n'},body_cache:{max_entries:8,max_bytes:4096}}});
const op={op:'update' as const,id:'A.md',body:'changed\n'};
const one:Commit=await store.submit(op,{key:'update',ifVersion:0});
if(one.replayed||one.version!==1)throw Error('initial write');
await store.saveCheckpoint();
await store.close();
const durable=await openHistoryStore('durable.sqlite',{backend:'native'});
try {
  if(!(await durable.submit(op,{key:'update',ifVersion:0})).replayed)throw Error('retry');
  if((await durable.verify()).version!==1)throw Error('replay');
  if((await durable.checkpoint()).body_cache?.oldest_first?.[0]?.text!=='entry\n')throw Error('retention');
} finally { await durable.close(); }

const engine = await loadEngine();
{
  const log:Transport=new ReplicaLog(engine,{collection:'sample'});
  const peer=new Replica(await loadEngine('native'),{device:'local',collection:'sample'});
  const edit=peer.submit('example',{op:'create',id:'n',path:'a.md',body:'First\n'});
  if (edit.state!=='pending'||peer.view().confirmed.ids.n) throw Error('pending capture');
  const online=Replica.restore(engine,peer.serialize());
  if ((await online.sync(log)).pending || online.receipt('example')?.seq!==1) throw Error('sync');
  if (online.asCollection().read('a.md').body!=='First\n') throw Error('replay');
  using offline=new StoredReplica(engine,'peer.sqlite',{device:'a',collection:'remote'});
  using server=new StoredReplicaLog(engine,'log.sqlite',{collection:'remote'});
  offline.submit('write',{op:'create',id:'n',path:'offline.md',body:'first'});
  if((await offline.sync(server)).pending || server.head.seq!==1) throw Error('durable sync');
  const backup:Backup=await openBackup(engine,await packBackup(engine,server));
  if(backup.head.seq!==1||backup.bytes!==0||backup.archive!==server.serialize())throw Error('backup round trip');
}
const pack = loadTypePack(engine,'node_modules/mdbase-blood/examples/packs/reading/v1');
const library=openDirectory(engine,'node_modules/mdbase-blood/examples/legacy');
const review=library.migration();
if (!review.valid || review.mode!=='analyze' || review.report.records_checked!==2) throw Error('migration analysis');
const migration=migrationPlan(engine,library.files,{mode:'apply',review});
if (!migration.valid || !migration.changes['Definitions/book.md']) throw Error('migration review');
const query: Query = {
  where:'priority > 1',
  select:['priority', {name:'double',expr:'priority * 2'}],
  order_by:[{field:'priority',direction:'desc'}]
};
const path = 'Tasks/a.md';
const files: Files = {[path]:'---\npriority: 3\n---\nbody'};
const cold = new Collection(engine, files);
if (cold.query(query).results[0]?.values?.double !== 6) throw Error('query');
if (cold.read(path).body !== 'body') throw Error('body');
for (const backend of ['native','wasm'] as const) {
  const indexed=await openIndexedSession(files,{backend,index:{fields:['priority']}});
  try{
    const sql={where:'priority == 3',select:['priority']};
    if(!(await indexed.explainIndex(sql)).supported)throw Error('index plan');
    if((await indexed.query(sql)).paths[0]!==path||indexed.stats().queries!==1)throw Error('SQL query');
  }finally{await indexed.close();}
  const session = await openSession(files,{backend});
  const manifest = await session.indexManifest({fields:['priority']});
  const projection = await session.indexRows({fields:['priority'], generation:manifest.generation});
  if(projection.rows.length!==manifest.records) throw Error('projection');
  try {
    const {version:ifVersion} = session;
    const op = {op:'update',path,patch:{priority:12}} as const;
    const r = await session.run([op,{op:'query',...query}],{ifVersion});
    if (!r.valid) throw Error('batch');
    if (r.results[0].frontmatter.priority !== 12 || r.results[1].paths[0] !== path) throw Error('read after write');
    if ((await session.sync({[path]:null},{ifVersion})).valid) throw Error('stale');
    const original = cold.read(path);
    const merge = await session.previewMerge(path,original,original.document+' text');
    if (merge.conflicts.length || merge.document!==original.document.replace('3','12')+' text') throw Error('preview');
    const rules = await session.mergeStrategies(path,['tags','priority']);
    if (rules.strategies.tags!=='union' || rules.strategies.priority!=='conflict') throw Error('strategies');
    const saved = await session.save(path,original,original.document+' text',{resolution:{digest:merge.digest,choices:[]}});
    const config = 'spec_version: "0.3.0"\n';
    const resource = 'mdbase.yaml';
    const result = await session.putResource(resource,config,{must_not_exist:true});
    const prior = await session.readResource(resource);
    if (result.results[0]?.revision !== prior.revision || prior.document !== config) throw Error('config');
    const del = await session.editResources([{op:'resource_delete',path:resource,base_revision:prior.revision}]);
    if (!del.results[0]?.changed || (await session.listResources()).resources.length) throw Error('delete resource');
    const app = {manifest_version:1,id:'demo.app',requirements:{}};
    const setup = await session.assessSetup(app);
    const definitions = await session.assessDefinitions(app);
    if (definitions.provision_digest !== setup.provision_digest) throw Error('setup identity');
    if ((await session.applySetup(app,setup)).has_changes) throw Error('empty app changed collection');
    const review = await session.assessTypePack(pack);
    if (!review.applicable || review.resources[0]?.mode !== 'seed') throw Error('assessment');
    const receipt = await session.applyTypePack(pack,review.assessment_digest);
    if (!receipt.staged_catalog.types.includes('book')) throw Error('missing book');
    const definition = '---\nkind: mdbase.type\nname: article\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
    const file = await session.newTypeFile(definition);
    const created = await session.createType(definition);
    const loaded = await session.inspectCatalog();
    if (created.path !== file.path || !loaded.config_valid || !loaded.types.includes(created.name)) throw Error('catalog');
    if (saved.frontmatter.priority !== 12 || saved.body !== 'body text') throw Error('stale document save');
  } finally {
    await session.close();
  }
}
const selection={contract:'demo.reading',version:'1.0.0'};
const books=openDirectory(engine,'node_modules/mdbase-blood/examples/contracts');
const page='Cards/The Waves.md';
const view=new Collection(engine,books.files).getContract(page,selection);
for (const backend of ['native','wasm'] as const) {
  const library=await openSession(books.files,{backend});
  try {
    const fields={title:'A new edition',finished:true};
    const patch=await library.mapContractWrite(selection,fields,{path:page});
    if(patch.base[0]?.key!=='book') throw Error('missing observed object');
    const result=await library.updateContractRecord(page,selection,fields,{
      if_revision:view.revision,if_implementation_digest:view.implementation_digest,
      if_contract_digest:view.contract_digest
    });
    if(result.contract_record.fields.title!==fields.title || result.frontmatter.shelf!=='Window') throw Error('contract update');
    const created=await library.createContractRecord('Cards/Orlando.md',selection,{title:'Orlando'});
    if(created.mapping.type!=='book'||created.contract_record.fields.finished!==false) throw Error('contract create');
  } finally { await library.close(); }
}
const admission = new RecordHistory(engine,{files:{}},{admission:'synced'});
const footprint = admission.checkSource('Note.md','---\na: 1\n---\n');
if (!footprint.valid) throw Error(footprint.error.details.limit);
if (footprint.depth!==2||footprint.values!==3) throw Error('wrong admission footprint');
admission.capture({id:'journal',new:{path:'Log.md',document:'---\nvisits: 1\n---\nHello!\n'}});
admission.submit({op:'update',id:'journal',patch:{visits:2}},{ifVersion:1});
if (!admission.current('journal')?.document.includes('visits: 2')) throw Error('submit failed');
for (const backend of ['native','wasm'] as const) {
  const live=await openHistory(admission.checkpoint(),{backend,admission:'local'});
  try {
    const patch={op:'update' as const,id:'journal',patch:{visits:3}};
    await live.preview(patch);
    await live.submit(patch,{ifVersion:0});
    if(live.version!==1||(await live.read('Log.md')).frontmatter.visits!==3) throw Error('resident history');
  } finally { await live.close(); }
}
const history = new RecordHistory(engine,{files});
const original = history.current(path);
if (!original) throw Error('missing history');
const edit = history.append({id:path,base:original,new:{path:'Tasks/Moved.md',document:'changed'}});
if (edit.status !== 'applied') throw Error('move');
const resumed = RecordHistory.replay(engine,history.serialize());
if (resumed.lookup(path)?.path !== 'Tasks/Moved.md') throw Error('alias');
const budget={threads:4,writeCheck:'events',stateJournal:'wal',apply:true} satisfies StdioOptions;
// @ts-expect-error The stdio server never accepts target-only protection.
const _unsupportedPolicy:StdioOptions={writeCheck:'targets'};
void _unsupportedPolicy;
if(typeof openStdioFolder!=='function' || budget.threads!==4)throw Error('missing SDK transport');
const folder=await Local.init('hosted',{name:'Offline',timezone:'UTC'},{backend:'native'});
let saved:Note;
try {
  const created=await folder.create({path:'Paths.md',frontmatter:{name:'A'},body:'Text'});
  saved=await folder.rename(created,'Moved.md',{ifRevision:created.revision});
  if(created.id!==saved.id || (await folder.query({where:'name == "A"'})).records[0]?.id!==created.id)
    throw Error('hosted identity');
} finally { await folder.close(); }
const opened=await Local.open('hosted',{backend:'wasm',writeCheck:'events',stateJournal:'wal'});
try {
  if((await opened.get(saved))?.path!=='Moved.md')throw Error('reopen');
  try {
    await opened.delete('missing.md');
    throw Error('missing delete');
  } catch(e) { if(!(e instanceof MdbaseError) || e.code!=='not_found')throw e; }
  await opened.update(saved,{set:{title:'New'}});
} finally { await opened.close(); }
{
  using checkout=ReplicaFolder.create(engine,'hosted',{device:'local',collection:'sample-folder'});
  using history=new StoredReplicaLog(engine,'order.sqlite',{collection:checkout.collection,initial:checkout.initial});
  checkout.submit('new-note',{op:'create',id:'item',path:'Another.md',body:'story'});
  if((await checkout.sync(history)).pending||checkout.receipt('new-note')?.seq!==1)throw Error('checkout');
  const {record_holds,reviewable}=checkout.view();
  if(reviewable&&record_holds?.length)checkout.resolveHolds('review',record_holds.map(({id,revision})=>({id,revision,how:'take_theirs'})));
  if (checkout.asCollection().read('Another.md').body!=='story')throw Error('materialization');
}

if (false) {
  // @ts-expect-error merging a held draft requires the reviewed revision and the chosen text
  const invalidChoice:import('mdbase-blood/replica-folder').FolderChoice={id:'hold',revision:'v1',how:'use'};
  // @ts-expect-error the public API takes revision strings
  opened.delete(saved,{ifRevision:7});
  // @ts-expect-error a rename requires a destination
  opened.batch([{op:'rename',target:'A.md'}]);
  // @ts-expect-error deletion requires an explicit null for the new version
  resumed.append({id:path,base:original});
}
const stored = resumed.append({op:'file_put',id:'pic',path:'t.webp',content:{
  kind:'blob',size:1,revision:'sha256:'+'1'.repeat(64),blob_id:'a'.repeat(64),part_size:8388608,id_epoch:1
}}, {source:'api',ifVersion:1});
if (stored.effects[0]?.kind!=='put_file'||resumed.fileAt('T.WEBP')?.id!=='pic') throw Error('file history');
const runtime = new RuntimeStore(':memory:', engine, 'demo');
try {
  const response = runtime.atomic({}, step => step({op:'bogus'}));
  if (response.valid) throw Error('unexpected runtime success');
} finally {
  runtime.close();
}

const watcher = await watchDirectory('notes',{intervalMs:0});
const directory = openDirectory(engine,'notes');
const preview = directory.plan([{op:'create',path,frontmatter:{priority:7}},{op:'query', ...query}]);
if (!preview.valid || preview.results[1].paths[0] !== path || preview.apply()[0] !== path) throw Error('commit');
if (recoverDirectory(engine,'notes').status !== 'clean') throw Error('journal');
const batch = await watcher.refresh();
const added = batch.events[0];
if (added?.kind !== 'record_created' || added.frontmatter.priority !== 7) throw Error('observation');
if ((await watcher.query(query)).paths[0] !== path) throw Error('live read');
await watcher.close();

async function typesOnly(module: WebAssembly.Module) {
  await watcher.listBases();
  (await watcher.executeBase('views/test.base',{window:{offset:0,limit:1}})).rows;
  await using session = await openWasmSession(module,files);
  const p = await session.plan({op:'query',...query});
  // @ts-expect-error check whether the version and the plan were accepted
  p.results[0].paths;
  if (p.valid) {
    const paths: string[] = p.results[0].paths;
    // @ts-expect-error query results contain a list of rows
    p.results[0].frontmatter;
    return paths;
  }
  // @ts-expect-error create-only and a specific revision are mutually exclusive
  cold.putResource('mdbase.yaml','x',{must_not_exist:true,base_revision:'y'});
  // @ts-expect-error delete does not accept document bytes
  await session.editResources([{op:'resource_delete',path:'_types/a.md',doc:'x'}]);
  const declaration={id:'dev.example.app',manifest_version:1 as const,requirements:{}};
  // @ts-expect-error A new record needs its source bytes.
  await session.assessSetup(declaration,{records:[{path:'a.md'}]});
  const definitions = cold.assessDefinitions(declaration);
  // @ts-expect-error A destructive plan always takes prior approval.
  migrationPlan(engine,files,{mode:'restore'});
  // @ts-expect-error A packing decision isn't approval for a migration.
  library.migration({mode:'apply',review:definitions});
  // @ts-expect-error Resource-only evidence cannot approve a full installation.
  cold.applySetup(declaration,definitions);
  // @ts-expect-error Neither can a digest string on its own.
  await session.applySetup(declaration, definitions.assessment_digest);
  // @ts-expect-error Pack application needs a review token.
  cold.applyTypePack(pack);
  // @ts-expect-error Each seed path must be a string.
  await session.assessTypePack(pack,{preserve_seed_targets:[true]});
  const plan = await session.explainBase('Board.base',{candidate_paths:true,property_types:{due:'date'}});
  if ('fields' in plan.semantic) plan.semantic.fields.join(',');
  plan.counts.unknown;
  cold.explainBase('Board.base').projection;
  const board = await session.executeBase('Board.base',{
    candidate_scan:true, 'x-blood-scan':true,
    window:{offset:0,limit:20},row_properties:['status'],inventory_order:['Board.base','task.md']
  });
  const positions: number[] | undefined = board.window?.groups[0]?.row_ordinals;
  const types: string[] | undefined = board.row_properties?.[0]?.types;
  // @ts-expect-error each page needs a positive row count
  cold.executeBase('Board.base',{window:{offset:1}});
  // @ts-expect-error row properties are names
  cold.executeBase('Board.base',{row_properties:[false]});
  // @ts-expect-error deletion deltas require null
  session.sync({'a.md':true});
  // @ts-expect-error allowed direction is asc or desc
  cold.query({order_by:[{field:'priority',direction:'down'}]});
  // @ts-expect-error durable submissions need an explicit retry key
  await store.submit(op,{ifVersion:0});
  // @ts-expect-error SQLite transactions cannot suspend
  runtime.atomic({},async apply => apply({op:'claim'}));
  // @ts-expect-error native executables cannot be selected for WASM
  openSession(files,{backend:'wasm',executable:'dev'});
}

import {openBrowserLibrary, type SavedCollection} from 'mdbase-blood/browser';
async function exampleIDB(source:WebAssembly.Module) {
  const library=await openBrowserLibrary(source,{database:'example'});
  const db=await library.create('Notes',{'A.md':'# Title\n'});
  const saved:SavedCollection=db.info;
  await db.query({where:'title != ""'});
  await db.refresh();
  await db.close();
  const copy=await library.open(saved.name);
  await copy.close();
  await library.remove(saved);
  library.close();
}
void exampleIDB;

import {InteropBridge, type Artifact, type ActionOutcome} from 'mdbase-blood/interop';
const hub=new InteropBridge(engine,{scope:'app'});
const who={application:'consumer',implementation:'local',version:'1.0.0'};
const peer=hub.connect('client',{identity:who,allow:{register_contract:true,register_provider:true,invoke:true}});
const call:Artifact={kind:'mdbase.contract',contract_type:'action',id:'consumer.echo',version:'1.0.0',
  input_schema:{dialect:'json-schema-2020-12',value:{type:'string'}},
  output_schema:{dialect:'json-schema-2020-12',value:{type:'string'}}};
const bound=peer.provide(call,(input,info)=>info.signal.aborted?'':input);
const response:ActionOutcome=await peer.invoke(bound.contract,'hello');
if(response.output!=='hello')throw Error('Interop client failed');
peer.dispose();

import {createInteropProfile,type ProfileClient} from 'mdbase-blood/interop';
const api=createInteropProfile(engine);
const profile=new api.InMemoryInteropBridge({authorize:()=>true});
const delegate:ProfileClient=profile.connect(who);
const echo={
  kind:'mdbase.contract',contract_type:'action',id:'consumer.echo',version:'1.0.0',
  input_schema:{dialect:'json-schema-2020-12',value:{type:'string'}},
} as const;
const mounted=await delegate.registerActionProvider({declaration_id:'consumer',handlers:[{
  contract:echo,handler_id:'echo',handler:(input,{invocation})=>invocation.request_id?input:null,
}]});
const echoed=await delegate.invokeAction<string,string>({contract:await api.exactContractReference(echo),input:'hello'});
if(echoed.status!=='succeeded'||echoed.output!=='hello'||mounted.declaration.declaration_digest!==echoed.provider_declaration_digest)
  throw Error('Profile bridge failed');
import {createWorkflowRuntime,type RuntimePolicy,type RuntimeWorkflow} from 'mdbase-blood/workflow';
const workflows=createWorkflowRuntime(engine);
const rules:RuntimePolicy={type:'runtime_policy',id:'local',version:'1.0.0',enabled:true,grants:[]};
const notice={
  kind:'mdbase.contract',contract_type:'event',id:'consumer.notice',version:'1.0.0',
  data_schema:{dialect:'json-schema-2020-12',value:{type:'string'}},
} as const;
await delegate.registerEventSource({declaration_id:'source',contracts:[{contract:notice}]});
const relay={...echo,id:'consumer.relay',
  input_schema:{dialect:'json-schema-2020-12',value:{type:'object',required:['text']}}} as const;
await delegate.registerActionProvider({declaration_id:'relay',handlers:[{
  contract:relay,handler_id:'relay',handler:input=>input,
}]});
const workflow:RuntimeWorkflow={type:'runtime_workflow',id:'consumer.action',name:'Relay',version:'1.0.0',
  enabled:true,triggers:[{id:'receive',event:await api.exactContractReference(notice)}],
  steps:[{id:'relay',action:await api.exactContractReference(relay),input:{text:{$expr:'event.data'}}}]};
const {event:noticeEvent}=await delegate.publishEvent({contract:await api.exactContractReference(notice),data:'test'});
const job={workflow,policy:rules,event:noticeEvent,trigger_id:'receive',bridge:profile.describe()};
const plan=await workflows.admitWorkflow(job);
if(!workflows.validateRuntimeRecord(workflow).valid||plan.plan?.steps[0]?.handler_id!=='relay')
  throw Error('Workflow admission failed');
const execution=await workflows.executeRuntimeEvent({...job,client:delegate,getPolicy:()=>rules});
if(execution.status!=='succeeded'||JSON.stringify(execution.steps[0]?.output)!=='{"text":"test"}')
  throw Error('Workflow action failed');
await mounted.dispose();
await profile.dispose();

import {createCelHost,type RecordActivation} from 'mdbase-blood/cel';
const cel=createCelHost(engine);
const cell:RecordActivation=cel.buildRecordActivation(cel.parseMarkdownRecord('item.md',
  '---\ncopies: 2\nprice: 2.0\n---\nField notes #trip/west\n'));
const amount=cel.evaluateCel('type(copies) == int && type(price) == double && file.hasTag("trip")',cell);
if(!amount.valid||amount.value!==true)throw Error('Standalone CEL failed');
