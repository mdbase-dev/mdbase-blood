import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Collection,openNativeSession,wasmSessions,nativeEngine,wasmEngine,openDirectory,watchDirectory} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const engines={native:nativeEngine(binary),wasm:await wasmEngine(bytes)};
const sessions={native:files=>openNativeSession(files,{executable:binary}),wasm:await wasmSessions(bytes)};
const revision=text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const note='Tasks/Checklist.md',type='_types/item.md',schema='_types/item.json',config='mdbase.yaml';
const def='---\nkind: mdbase.type\nname: item\nversion: 1\nmatch: {where: {type: item}}\n'+
  'schema: {dialect: json-schema-2020-12, ref: item.json}\ncollection: {read_defaults: {rank: 3}}\n---\n';
const source='{"type":"object","properties":{"rank":{"type":"integer"}}}\r\n';
const text='---\ntype: item\ntitle: Grocery list\n---\n';
const base={[note]:text,[config]:'spec_version: "0.3.0"\n','Extra.list':'Hi'};
const put=(path,doc,options={})=>({op:'resource_put',path,doc,...options});
const remove=(path,options={})=>({op:'resource_delete',path,...options});
const installs=[put(type,def,{must_not_exist:true}),put(schema,source)];
const batch=operations=>({op:'resource_batch',operations});

for(const [backend,open] of Object.entries(sessions)){
  const engine=engines[backend];
  test(backend+' depends on the complete proposed catalog and invalidates sessions only on commit',async t=>{
    const db=await open(base);
    t.after(()=>db.close());
    const check=async rank=>{
      const r=await db.read(note);
      assert.equal(r.document,text);
      assert.equal(r.effective_frontmatter.rank,rank);
      const q=await db.query({where:'rank == 3',select:['rank']});
      assert.deepEqual(q.paths,rank===3?[note]:[]);
    };
    const first=await db.plan([batch(installs),{op:'read',path:note}]);
    assert.ok(first.valid);
    assert.deepEqual(first.changes,{[type]:def,[schema]:source});
    assert.equal(first.results[1].effective_frontmatter.rank,3);
    await assert.rejects(()=>db.putResource(type,def),/invalid_record/);
    assert.throws(()=>db.run([]),/Expected collection operations/);
    const trial=await db.editResources(installs,{dry_run:true});
    assert.deepEqual(trial.catalog.types,['item']);
    assert.equal(trial.dry_run,true);
    assert.equal(db.version,1);
    assert.deepEqual(await db.snapshot(),base);
    const installed=await db.editResources(installs);
    assert.deepEqual(installed.results.map(r=>r.revision),[revision(def),revision(source)]);
    assert.deepEqual((await db.listResources()).resources.map(r=>r.path),[schema,type,config]);
    assert.equal(db.version,2);
    await check(3);
    const prior=await db.readResource(type);
    const updated=def.replace('rank: 3','rank: 9');
    const refused=await db.run([put(type,updated),{op:'delete',path:'missing.md'}]);
    assert.equal(refused.valid,false);
    await check(3);
    await assert.rejects(()=>db.deleteResource(schema),/invalid_record/);
    await assert.rejects(()=>db.putResource(type,updated,{must_not_exist:true}),/path_taken/);
    const noop=await db.putResource(type,def,{base_revision:prior.revision});
    assert.equal(noop.results[0].changed,false);
    assert.equal(db.version,2);
    assert.equal((await db.putResource(type,updated,{base_revision:prior.revision})).results[0].previous_revision,revision(def));
    await check(9);
    const stale=await db.run(remove(type,{base_revision:prior.revision}));
    assert.equal(stale.valid,false);
    assert.equal(stale.results[0].error.current_revision,revision(updated));
    assert.deepEqual(stale.changes,{});
    assert.equal(db.version,3);
    const del=await db.editResources([remove(schema),remove(type,{base_revision:revision(updated)})]);
    assert.equal(del.results[1].changed,true);
    assert.equal(db.version,4);
    assert.deepEqual(await db.snapshot(),base);
    const result=await db.deleteResource(type);
    assert.equal(result.results[0].changed,false);
    assert.equal(db.version,4);
  });
  test(backend+' config migration reclassifies paths in the same transaction and guards inputs',async t=>{
    const initial={...base,[type]:def,[schema]:source};
    const db=await open(initial);
    t.after(()=>db.close());
    const next=base[config]+'settings: {types_folder: definitions, record_extensions: [md, list]}\n';
    const ops=[put('definitions/item.md',def),put('definitions/item.json',source),remove(type),remove(schema),put(config,next)];
    const report=await db.run([batch(ops),{op:'read',path:'Extra.list'},{op:'read',path:note}]);
    assert.equal(report.valid,true);
    assert.equal(report.results[1].body,'Hi');
    assert.equal(report.results[2].effective_frontmatter.rank,3);
    assert.equal(db.catalog.types_folder,'definitions');
    assert.deepEqual((await db.listResources()).resources.map(r=>r.path),['definitions/item.json','definitions/item.md',config]);
    assert.equal(db.version,2);
    for(const entries of [[],[put('other.json','{}')],[remove('_types/old.md')],[remove('definitions/../test.md')],
      [put('definitions/T.txt','A'),put('definitions/t.txt','B')],[put('definitions/other/mdbase.yaml',base[config])],
      [{op:'delete',path:'whatever'}],[put(config,next,{base_revision:'bad'})],[remove(config,{if_revision:revision('bad')})],
      [put(config,next,{base_revision:revision(next),must_not_exist:true})],
      [put(config,next,{dry_run:true})],[put(config,next,{baseRevision:revision('wrong')})],Array.from({length:1001},(_,i)=>remove('definitions/'+i+'.txt'))]){
      const failure=await db.run(batch(entries));
      assert.equal(failure.valid,false);
      assert.deepEqual(failure.changes,{});
      assert.equal(db.version,2);
    }
    const current=new Collection(engine,await db.snapshot());
    assert.deepEqual(await db.listResources(),current.listResources());
    assert.equal(current.readResource(config).document,next);
    assert.equal(current.deleteResource(config,{base_revision:revision(next)}).catalog.records,2);
    assert.equal(current.read('definitions/item.md').document,def);
    assert.throws(()=>current.read('Extra.list'),/not_found/);
  });


  test(backend+' local contract registration classifies its schema, never its neighbours',async t=>{
    const contractPath='_contracts/item.md',target='schemas/item.json';
    const contract='---\nkind: mdbase.contract\nid: demo.item\ncontract_type: record\nversion: 1.0.0\n'+
      'record_schema: {dialect: json-schema-2020-12, ref: ../schemas/item.json}\n---\n';
    const unowned='schemas/private.json';
    const db=await open({[unowned]:'{}'});
    t.after(()=>db.close());
    await assert.rejects(()=>db.putResource(target,source),/not_a_resource_path/);
    await db.editResources([put(target,source),put(contractPath,contract)]);
    const info=await db.readResource(target);
    assert.equal(info.kind,'schema');
    assert.equal(info.document,source);
    assert.equal(info.bytes,Buffer.byteLength(source));
    await assert.rejects(()=>db.deleteResource(target),/invalid_record/);
    await assert.rejects(()=>db.deleteResource(unowned),/not_a_resource_path/);
    await db.deleteResource(contractPath);
    assert.deepEqual((await db.listResources()).resources,[]);
    await assert.rejects(()=>db.readResource(target),/not_a_resource_path/);
    await assert.rejects(()=>db.editResources([put(target,'{}'),put(contractPath,contract)]),/path_taken/);
    await db.editResources([put(target,'{}',{base_revision:info.revision}),put(contractPath,contract)]);
    await db.editResources([remove(target),remove(contractPath)]);
    assert.deepEqual(await db.snapshot(),{[unowned]:'{}'});
  });
}

function local(t) {
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','resource-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'Tasks'));
  writeFileSync(join(dir,note),text);
  writeFileSync(join(dir,config),base[config]);
  return dir;
}
function invoke(root,node,args,input='',expect=0) {
  const call=['-C',root,...args];
  const {status,stdout,stderr,error}=spawnSync(node?process.execPath:binary,node?['bin/mdbase-blood.mjs',...call]:call,
    {input,encoding:'utf8',timeout:30000});
  if(error) throw error;
  assert.equal(status,expect,JSON.stringify({args,stdout,stderr}).slice(0,400));
  return expect===2?stderr:JSON.parse(stdout);
}
for(const node of [false,true]){
  test((node?'Node':'native')+' journal applies a staged catalog once and checks stale resources across hosts',async t=>{
    const root=local(t);
    const cli=(args,input,expect)=>invoke(root,node,args,input,expect);
    const run=['run','-'],preview=JSON.stringify(batch(installs));
    const proposal=cli(run,preview);
    assert.equal(proposal.valid,true);
    assert.deepEqual(proposal.applied,[]);
    assert.equal(existsSync(join(root,type)),false);
    assert.deepEqual(cli([...run,'--apply'],preview).applied,[schema,type]);
    assert.equal(invoke(root,!node,['read',note]).effective_frontmatter.rank,3);
    const prior=cli(['resource',type]);
    const next=def.replace('rank: 3','rank: 5');
    const args=['put-resource',type,'-','--if-revision',prior.revision,'--apply'];
    cli(args,next);
    const stale=invoke(root,!node,args,def,1);
    assert.equal(stale.error.current_revision,revision(next));
    assert.equal(cli(['read',note]).effective_frontmatter.rank,5);
    assert.equal(readFileSync(join(root,note),'utf8'),text);
    cli(['delete-resource',schema,'--apply'],'',1);
    assert.equal(readFileSync(join(root,schema),'utf8'),source);
    const asset='_types/metadata/local.txt',doc='\ufeffNotes ✨\r\n';
    const putAsset=['put-resource',asset,'-','--create-only','--apply'];
    cli(putAsset,doc);
    cli(putAsset,'replacement',1);
    cli([...putAsset,'--if-revision',revision(doc)],'inconsistent',2);
    assert.equal(invoke(root,!node,['resource',asset]).document,doc);
    assert.equal(invoke(root,!node,['resources']).resources.find(r=>r.path===asset).bytes,Buffer.byteLength(doc));
    invoke(root,!node,['delete-resource',asset,'--if-revision',revision(doc),'--apply']);
    assert.equal(existsSync(join(root,asset)),false);
    assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
    const before=openDirectory(engines.wasm,root);
    const planned=before.plan(remove(type));
    assert.ok(planned.valid);
    writeFileSync(join(root,schema),source+' ');
    assert.throws(()=>planned.apply(),/concurrent|changed|conflict/i);
    assert.equal(readFileSync(join(root,type),'utf8'),next);
  });
}
test('watch refreshes configured resource directories and keeps an uncommitted draft off disk',async t=>{
  const root=local(t);
  const cfg=base[config]+'settings: {types_folder: Rules, contracts_folder: api}\n';
  writeFileSync(join(root,config),cfg);
  for(const p of ['Rules','api','Ignore']) {
    mkdirSync(join(root,p));
    writeFileSync(join(root,p,'data.info'),'initial');
  }
  const live=await watchDirectory(root,{backend:'wasm',intervalMs:0});
  t.after(()=>live.close());
  const view=()=>openDirectory(engines.native,root);
  assert.equal(view().files['Ignore/data.info'],undefined);
  assert.equal(view().files['Rules/data.info'],'initial');
  const before=await live.refresh();
  assert.equal(before.events.length,0);
  const draft=view().plan(put('Rules/data.info','edited'));
  assert.ok(draft.valid);
  assert.equal(view().files['Rules/data.info'],'initial');
  draft.apply();
  const after=await live.refresh();
  assert.ok(after.version>before.version);
  assert.equal(view().files['Rules/data.info'],'edited');
  writeFileSync(join(root,config),base[config]);
  await live.refresh();
  assert.equal(view().files['Rules/data.info'],undefined);
});
