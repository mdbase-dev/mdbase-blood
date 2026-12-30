import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine,openReplica,openReplicaLog} from '../../lib/node.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const read=path=>readFileSync(new URL('../../examples/'+path,import.meta.url),'utf8');
const source='---\ntitle: Book\ndone: false\n---\nRead it.\n';
const card='Cards/The Waves.md',contract={id:'demo.reading',version:'1.0.0'};
const bookFiles=Object.fromEntries(['_contracts/reading.md','_types/book.md',card,'mdbase.yaml']
  .map(path=>[path,read('contracts/'+path)]));
const article={files:{'A.md':source,'See.md':'Look at [[A]].\n'}};
const byPath={path:'A.md'};
const include={document:true,body:true,links:true,effective:true,diagnostics:true};
const initial=()=>structuredClone(article);
const stall=ms=>new Promise(resolve=>setTimeout(resolve,ms));

for(const backend of (process.env.MDBASE_SDK_BACKENDS??'wasm native').split(' ')){
  const engine=await loadEngine(backend);
  const run=(name,work)=>test(backend+' '+name,{timeout:30000},async t=>{
    const owned=[];
    const own=x=>{owned.push(x);return x;};
    t.after(async()=>{for(const resource of owned.reverse())await resource.close();});
    const collection=sdk.uuidv7();
    async function open({data=initial(),device=sdk.uuidv7(),online=true,peer,log,resident=false,timezone}={}){
      const options={collection,initial:data};
      peer??=resident?own(await openReplica({backend,...options,device})):new Replica(engine,{...options,device});
      log??=resident?own(await openReplicaLog({backend,...options})):new ReplicaLog(engine,options);
      const host=own(await openSdkHost(sdk,engine,peer,{log,online}));
      const client=own(await sdk.connect({app:{name:'Test',version:'1'},connector:host,reconnect:false,timezone}));
      return {client,host,peer,log};
    }
    await work({open,own,collection});
  });

  const book=read('packs/reading/v1/types/book.md');
  const path='_types/book.md',lock='mdbase.lock.yaml',opts={installedBy:'dev.example.books'};
  const pack=(document=book,version='1.0.0',mode='managed')=>({
    manifest:{kind:'mdbase.type-pack',id:'dev.mdbase.reading',version,
      resources:[{kind:'type',mode,source:'book.md',target:path,digest:sdk.revisionOf(document)}]},
    resources:[{source:'book.md',document}]
  });
  const write=(client,doc,revision)=>client.submit([{kind:'resource_put',path,doc,
    ...(revision?{baseRevision:revision}:{mustNotExist:true})}],{wait:'confirmed'});

  run('reviews a type pack without a write and confirms the entire apply with one receipt',async({open})=>{
    const {client,log}=await open({resident:true});
    const plan=await client.typePacks.plan(pack(),opts);
    assert.equal(plan.status,'install');
    assert.equal(plan.canApply,true);
    assert.deepEqual(plan.summary.create,[path]);
    assert.equal(plan.lock.action,'create');
    assert.equal(log.head.seq,0);
    await assert.rejects(()=>client.resources.get(path),{code:'not_found'});
    const result=await client.typePacks.apply(plan,{wait:'confirmed'});
    assert.equal(result.outcome,'applied');
    assert.equal(result.receipt.installedBy,opts.installedBy);
    assert.equal(log.head.seq,1);
    assert.equal((await client.resources.get(path)).text,book);
    assert.equal((await client.resources.get(lock)).revision,plan.lock.digest);
    const now=await client.typePacks.plan(pack(),opts);
    assert.equal(now.status,'current');
    assert.deepEqual(now.current,result.receipt);
    assert.deepEqual(now.summary.unchanged,[path]);
    assert.equal((await client.typePacks.apply(now)).outcome,'already_current');
    assert.equal(log.head.seq,1);
  });

  run('offline seed installation is readable locally and survives confirmation',async({open})=>{
    const {client,host,log,peer}=await open({online:false});
    const seed=pack(book,'1.0.0','seed');
    const plan=await client.typePacks.plan(seed,opts);
    const local=await client.typePacks.apply(plan);
    assert.equal(local.outcome,'pending');
    assert.equal(local.receipt.resources[0].originDigest,sdk.revisionOf(book));
    assert.equal((await client.resources.get(path)).state,'pending');
    assert.equal(log.head.seq,0);
    const other=await client.describe({definitions:true});
    assert.equal(other.types[0].name,'book');
    assert.equal((await client.pendingWrites()).length,1);
    await host.sync();
    assert.equal((await local.write.confirmed).state,'confirmed');
    const {client:restored}=await open({peer:Replica.restore(engine,peer.serialize()),log});
    assert.equal((await restored.typePacks.plan(seed,opts)).status,'current');
    assert.equal((await restored.resources.get(path)).text,book);
  });

  run('an explicit type adoption is bound to the revision that was reviewed',async({open})=>{
    const {client,log}=await open({data:{files:{[path]:book+'Changed.\n'}}});
    const refused=await client.typePacks.plan(pack(),opts);
    assert.equal(refused.canApply,false);
    assert.equal(refused.refusal.code,'type_pack_conflict');
    assert.equal(refused.adoptable[path],sdk.revisionOf(book+'Changed.\n'));
    const adopt={...opts,adopt:refused.adoptable};
    const plan=await client.typePacks.plan(pack(),adopt);
    assert.equal(plan.resources[0].adoptedFromDigest,refused.adoptable[path]);
    assert.deepEqual(plan.summary.update,[path]);
    await write(client,book+'Other.\n',refused.adoptable[path]);
    await assert.rejects(()=>client.typePacks.apply(plan),{code:'conflict',reason:'concurrent_modification'});
    assert.equal((await client.resources.get(path)).text,book+'Other.\n');
    await assert.rejects(()=>client.resources.get(lock),{code:'not_found'});
    assert.equal(log.head.seq,1);
    const fresh=await client.typePacks.plan(pack(),opts);
    const reviewed=await client.typePacks.plan(pack(),{...opts,adopt:fresh.adoptable});
    assert.equal((await client.typePacks.apply(reviewed,{wait:'confirmed'})).outcome,'applied');
    assert.equal((await client.resources.get(path)).text,book);
    assert.equal(log.head.seq,2);
  });

  run('the SDK sends a revision guard for matching bytes adopted into a new lock',async({open})=>{
    const {client,log}=await open({data:{files:{[path]:book}}});
    const reviewed=await client.typePacks.plan(pack(),opts);
    assert.deepEqual(reviewed.summary.adopt,[path]);
    const saved=client.submit.bind(client);
    let submitted;
    client.submit=(ops,options)=>{submitted=ops;return saved(ops,options);};
    const result=await client.typePacks.apply(reviewed,{wait:'confirmed'});
    assert.deepEqual(submitted[0],{kind:'resource_put',path,doc:book,baseRevision:sdk.revisionOf(book)});
    assert.equal(submitted[1].mustNotExist,true);
    assert.equal(submitted[1].path,lock);
    assert.equal(result.outcome,'applied');
    assert.equal(log.head.seq,1);
  });

  run('pack target overrides, upgrades, downgrade refusals and bad input survive the wire',async({open})=>{
    const config='spec_version: "0.3.0"\nsettings:\n  types_folder: Definitions\n';
    const {client,log}=await open({data:{files:{'mdbase.yaml':config}}});
    const target='Definitions/book.md';
    const first=await client.typePacks.plan(pack(),opts);
    assert.deepEqual(first.summary.create,[target]);
    const v2=pack(book+'Second edition.\n','2.0.0');
    const install=await client.typePacks.plan(pack(),{...opts,targetOverrides:{[path]:target}});
    await client.typePacks.apply(install,{wait:'confirmed'});
    const upgrade=await client.typePacks.plan(v2,opts);
    assert.equal(upgrade.status,'upgrade');
    assert.deepEqual(upgrade.summary.update,[target]);
    await client.typePacks.apply(upgrade,{wait:'confirmed'});
    const older=await client.typePacks.plan(pack(),opts);
    assert.equal(older.status,'downgrade');
    assert.equal(older.refusal.code,'type_pack_downgrade');
    await assert.rejects(()=>client.typePacks.apply(older),{code:'conflict',reason:'type_pack_downgrade'});
    const bad=pack();
    bad.resources[0].document+='Different';
    await assert.rejects(()=>client.typePacks.plan(bad,opts),{code:'invalid_request'});
    await assert.rejects(()=>client.typePacks.plan(pack(),{...opts,adopt:{[target]:'invalid'}}),
      {code:'invalid_request',reason:'invalid_type_pack_request'});
    await assert.rejects(()=>client.typePacks.plan(pack(),{...opts,preserveSeedTargets:Array(257).fill(target)}),
      {code:'invalid_request',reason:'invalid_type_pack_request'});
    assert.equal(log.head.seq,2);
  });

  run('unknown catalog zone falls back to session while explicit zones stay strict',async({open})=>{
    const data={files:{
      'yesterday.md':'---\ndue: 2026-12-02\n---\n',
      'today.md':'---\ndue: 2026-12-03\n---\n'
    }};
    const {client}=await open({data,timezone:'America/Los_Angeles'});
    const config=name=>'spec_version: "0.3.0"\nsettings:\n  timezone: '+name+'\n';
    await (await client.resources.put('mdbase.yaml',config('Australia/Melbourne'))).confirmed;
    const real=Date.now;
    try{
      Date.now=()=>Date.parse('2026-12-03T00:30:00Z');
      const query={where:'due == today()'};
      const paths=async q=>(await client.query(q)).records.map(r=>r.path);
      assert.deepEqual(await paths(query),['today.md']);
      const base=await client.resources.get('mdbase.yaml');
      await (await client.resources.put('mdbase.yaml',config('Australia/Melborne'),{baseRevision:base.revision})).confirmed;
      assert.equal((await client.describe()).settings.timezone,'Australia/Melborne');
      assert.deepEqual(await paths(query),['yesterday.md']);
      assert.deepEqual(await paths({...query,timezone:'UTC'}),['today.md']);
      await assert.rejects(()=>client.query({...query,timezone:'Australia/Melborne'}),
        {code:'invalid_request',reason:'invalid_timezone'});
    }finally{ Date.now=real; }
  });

  run('reads exact source, stable identities, projections and cursor pages',async({open})=>{
    const {client,host,peer}=await open();
    const a=await client.get(byPath,{include});
    assert.equal(a.document,source);
    assert.equal(a.revision,sdk.revisionOf(source));
    assert.equal(a.body,'Read it.\n');
    assert.deepEqual(a.frontmatter,a.effective);
    assert.equal(a.id,(await client.get(a.id)).id);
    assert.equal((await client.find({path:'absent.md'})),null);
    const {client:restored}=await open({peer:Replica.restore(engine,peer.serialize())});
    assert.equal((await restored.get(byPath)).id,a.id);
    const query={limit:1,select:['title'],order_by:[{field:'file.path',direction:'asc'}]};
    const first=await client.query(query);
    assert.deepEqual(first.records[0].values,{title:'Book'});
    assert.equal(first.totalCount,2);
    assert.equal(first.hasMore,true);
    assert.equal((await client.query({...query,cursor:first.cursor})).records[0].path,'See.md');
    const pages=[];
    for await(const page of client.pages(query))pages.push(page.records[0].id);
    assert.equal(new Set(pages).size,2);
    await host.goOffline();
    await client.update(a,{patch:{title:'More'}});
    await assert.rejects(()=>client.query({...query,cursor:first.cursor}),{code:'invalid_request',reason:'cursor_stale'});
    const resets=[];
    for await(const page of client.pages({...query,cursor:first.cursor},{onReset:info=>resets.push(info.reason)}))
      assert.equal(page.records.length,1);
    assert.deepEqual(resets,['cursor_stale']);
  });

  run('reads through a versioned peer index without mixing in an out-of-band save',async({open})=>{
    const {client,host,peer}=await open({resident:true,online:false});
    const plan=peer.plan.bind(peer);
    const methods=[];
    const initialVersion=peer.version;
    let race;
    peer.plan=async(op,options)=>{
      assert.equal(options.ifVersion,peer.version);
      methods.push(op.method??op.op);
      if(race){
        const submit=race;
        race=undefined;
        await submit();
      }
      return plan(op,options);
    };
    const first=await client.query({limit:1});
    assert.equal(first.records[0].path,'A.md');
    const second=await client.query({limit:1,cursor:first.cursor});
    assert.equal(second.records[0].path,'See.md');
    assert.equal((await client.get(byPath,{include})).document,source);
    assert.equal((await client.backlinks(first.records[0])).backlinks[0].record.path,'See.md');
    assert.deepEqual(methods,['query','query','get','backlinks']);
    const ids=(await peer.view()).visible.ids;
    const id=Object.keys(ids).find(id=>ids[id]==='A.md');
    race=()=>peer.submit('outside',{op:'update',id,patch:{title:'Later'}});
    const pinned=await client.get(byPath,{include});
    assert.ok(peer.version>initialVersion);
    assert.equal(pinned.document,source);
    assert.equal(pinned.state.state,'confirmed');
    await host.refresh();
    const current=await client.get(byPath,{include});
    assert.equal(current.frontmatter.title,'Later');
    assert.equal(current.id,pinned.id);
    assert.equal(current.state.state,'pending');
    await assert.rejects(()=>client.query({limit:1,cursor:first.cursor}),{reason:'cursor_stale'});
    assert.equal(methods.filter(x=>x==='get').length,3);
  });

  run('previews link edits without capturing, then applies them and recovers historical revisions',async({open})=>{
    const {peer,client}=await open({resident:true});
    const a=await client.get(byPath);
    const ref=await client.get({path:'See.md'});
    const before=await peer.serialize();
    assert.deepEqual((await client.preflightRename(a,'New.md')).rewrites,
      [{record:ref.id,path:'See.md',from:'[[A]]',to:'[[New]]'}]);
    assert.deepEqual((await client.preflightDelete(a)).broken,
      [{record:ref.id,path:'See.md',raw:'[[A]]',target:a.id}]);
    assert.equal(await peer.serialize(),before);
    const w=await client.update(a,{patch:{title:'Test'}});
    const write=await w.confirmed;
    const version=write.records[0].revision;
    const moved=await client.rename(a,'New.md',{updateRefs:true});
    await moved.confirmed;
    assert.equal((await client.get(ref.id,{include})).body,'Look at [[New]].\n');
    assert.equal((await client.get(a.id)).path,'New.md');
    const original=await client.receipt(w.mutationId);
    assert.equal(original.records[0].revision,version);
    assert.equal(original.records[0].path,'A.md');
    const deleted=await client.delete(a.id);
    assert.equal((await deleted.confirmed).records.length,0);
    assert.equal((await client.receipt(w.mutationId)).records[0].revision,version);
    await assert.rejects(()=>client.receipt(sdk.uuidv7()),{code:'not_found'});
  });

  run('resolves references, pages backlinks and refuses continuations after a change',async({open})=>{
    const data=initial();
    data.files['Z.md']='See [[A#Chapter]] or [[A]].';
    const {client}=await open({data,online:false});
    const a=await client.get(byPath);
    const {resolutions}=await client.resolveLinks('See.md',['[[A]]','[[Other]]','https://example.org']);
    assert.equal(resolutions[0].target,a.id);
    assert.equal(resolutions[1].kind,'not_found');
    assert.equal(resolutions[2].kind,'invalid');
    const first=await client.backlinks(a,{limit:1,include});
    assert.equal(first.backlinks[0].record.path,'See.md');
    assert.equal(first.backlinks[0].links[0].resolution.target,a.id);
    const next=await client.backlinks(a,{limit:1,cursor:first.cursor,include});
    assert.equal(next.backlinks[0].links.length,2);
    assert.equal(next.cursor,undefined);
    await client.update(a,{patch:{done:true}});
    await assert.rejects(()=>client.backlinks(a,{cursor:first.cursor,include}),{reason:'cursor_stale'});
  });

  run('tracks optimistic records, pending operations, cancellation and confirmation',async({open,own})=>{
    const {host,client,peer}=await open({online:false,resident:true});
    const observer=own(await host.client());
    const live=own(observer.live({where:'done == true'},{include}));
    await live.ready;
    assert.deepEqual(live.records,[]);
    const note=await client.get(byPath);
    const write=await client.update(note,{patch:{done:true}},{include});
    assert.equal(write.state,'pending');
    assert.equal(client.status.pending,1);
    assert.equal(live.records[0].state.state,'pending');
    const [queued]=await observer.pendingWrites();
    assert.equal(queued.receipt.mutation,write.mutationId);
    assert.deepEqual(queued.ops[0].patch,{done:true});
    assert.deepEqual(queued.ops[0].base,[{key:'done',observed:false}]);
    assert.equal((await observer.awaitReceipt(write.mutationId,{timeoutMs:3})).state,'pending');
    const abort=new AbortController();
    const wait=observer.awaitReceipt(write.mutationId,{signal:abort.signal});
    await stall(5);
    abort.abort();
    await assert.rejects(wait,{code:'cancelled'});
    const watch=observer.awaitReceipt(write.mutationId,{timeoutMs:5000});
    await host.sync();
    assert.equal((await watch).seq,1);
    assert.equal((await write.confirmed).seq,1);
    assert.equal(live.records[0].state.state,'confirmed');
    assert.equal(live.records[0].id,note.id);
    assert.equal(peer.pending,0);
    assert.deepEqual(await client.pendingWrites(),[]);
  });

  run('paginates one multi-record edit without losing a same-version row',async({open})=>{
    const {client,host}=await open({online:false});
    const start=await client.changes();
    assert.equal(start.reset,false);
    const note=await client.get(byPath);
    const w=await client.rename(note,'B.md',{updateRefs:true});
    const first=await client.changes({cursor:start.cursor,limit:1});
    assert.equal(first.changes.length,1);
    await host.sync();
    await w.confirmed;
    const second=await client.changes({cursor:first.cursor,limit:1});
    assert.equal(second.changes.length,1);
    assert.equal(second.changes[0].version,first.changes[0].version);
    assert.deepEqual([first.changes[0].path,second.changes[0].path].sort(),['B.md','See.md']);
    assert.equal((await client.changes({cursor:second.cursor})).changes.length,2);
    assert.equal((await client.changes({cursor:'0'})).reset,true);
  });

  run('lost append response can be recovered once after a durable capture',async({open,collection})=>{
    const service=new ReplicaLog(engine,{collection,initial:initial()});
    const lost=Error('lost acknowledgement');
    const log={read:(...args)=>service.read(...args),append(packet){service.append(packet);throw lost;}};
    const {client,host,peer}=await open({log});
    const captured=await client.update(await client.get(byPath),{patch:{done:true}});
    for(let i=0;host.online&&i<100;i++)await stall(10);
    assert.equal(host.lastSyncError,lost);
    assert.equal(service.head.seq,1);
    assert.equal(captured.state,'pending');
    assert.equal(peer.pending,1);
    const recovered=await open({log:service,online:false,peer:Replica.restore(engine,peer.serialize())});
    assert.equal((await recovered.client.pendingWrites())[0].receipt.mutation,captured.mutationId);
    await recovered.host.sync();
    const result=await recovered.client.awaitReceipt(captured.mutationId);
    assert.equal(result.seq,1);
    assert.equal(service.head.seq,1);
    await host.sync();
    assert.equal((await captured.confirmed).seq,1);
    assert.equal(host.lastSyncError,undefined);
  });

  run('resolves a real concurrent field conflict with both values preserved',async({open})=>{
    const {client,host,log}=await open({online:false});
    const other=await open({log});
    const a=await client.get(byPath);
    const mine=await client.update(a,{patch:{title:'Left'}});
    const theirs=await other.client.update(await other.client.get(byPath),{patch:{title:'Right'}});
    await theirs.confirmed;
    await host.sync();
    const confirmed=await mine.confirmed;
    assert.equal(confirmed.status,'conflicted');
    const [entry]=await client.listConflicts({record:a.id});
    assert.equal(entry.conflict.base.value,'Book');
    assert.equal(entry.conflict.kept.value,'Right');
    assert.equal(entry.conflict.lost.value,'Left');
    assert.equal((await client.get(a.id)).state.unresolved,1);
    const chosen=await client.resolveConflict(entry,'title','Both');
    await chosen.confirmed;
    await other.host.sync();
    assert.equal((await other.client.get(a.id)).frontmatter.title,'Both');
    assert.deepEqual(await other.client.listConflicts(),[]);
    assert.deepEqual(await client.listConflicts(),[]);
  });

  run('idempotent intents keep the exact revision after another commit',async({open,own})=>{
    const {host,client,log}=await open();
    const create=who=>who.create({path:'Receipt.md',body:'original'},{intent:'batch-1'});
    const write=await create(client);
    const saved=await write.confirmed;
    const id=saved.records[0].id;
    await (await client.update(id,{body:'Changed'})).confirmed;
    const retried=await create(own(await host.client()));
    assert.equal(retried.mutationId,saved.mutation);
    assert.equal((await retried.confirmed).records[0].revision,saved.records[0].revision);
    assert.equal(log.head.seq,2);
    assert.equal((await client.get(id,{include})).body,'Changed');
  });

  run('validation binds each diagnostic to a version and preserves target order',async({open})=>{
    const data=initial();
    data.files['_types/task.md']=read('tasks/_types/task.md');
    data.files['Broken.md']='---\ntype: task\ntitle: Errand\nstatus: invalid\n---\n';
    const {client}=await open({data,resident:true});
    const bad=await client.get({path:'Broken.md'});
    const a=await client.get(byPath);
    const result=await client.validate({refs:[bad,a.id,{path:'Broken.md'}]});
    assert.deepEqual(result.map(x=>x.id),[bad.id,a.id,bad.id]);
    assert.equal(result[0].revision,bad.revision);
    assert.equal(result[0].issues[0].tier,'single_record');
    assert.equal((await client.validate()).length,3);
    await (await client.update(a,{patch:{title:'New'}})).confirmed;
    await assert.rejects(()=>client.validate({refs:[a]}),{reason:'record_validation_stale'});
  });

  run('catalog, temporal typing, resource pages and guarded type creation',async({open})=>{
    const {client,host}=await open({online:false,resident:true});
    const doc=read('tasks/_types/task.md');
    const created=await client.createType(doc);
    assert.equal(created.path,'_types/task.md');
    const first=await client.resources.get(created.path);
    assert.equal(first.text,doc);
    assert.equal(first.state,'pending');
    await host.sync();
    await created.write.confirmed;
    const summary=await client.describe();
    assert.equal(summary.types[0].definition,undefined);
    const info=await client.describe({definitions:true});
    const task=info.types[0];
    assert.equal(task.revision,first.revision);
    assert.equal(task.definition.kind,'mdbase.type');
    assert.equal(task.schema.properties.due.format,'date');
    const result=await client.describeTyping(['task'],['due','created','title','sub.due']);
    assert.deepEqual(result.fields.map(row=>row.hint),['date','date_time','none','none']);
    const next=await client.createType(doc.replace('name: task','name: work'));
    await next.write.confirmed;
    const page=await client.resources.list({folder:'_types',text:true,limit:1});
    assert.equal(page.complete,false);
    assert.equal(page.resources[0].state,'confirmed');
    const end=await client.resources.list({folder:'_types',text:true,cursor:page.cursor});
    assert.equal(end.complete,true);
    assert.equal(end.resources[0].path,'_types/work.md');
    await assert.rejects(()=>client.createType(doc),{code:'conflict',reason:'type_conflict'});
    await (await client.update(await client.get(byPath),{patch:{done:true}})).confirmed;
    await assert.rejects(()=>client.resources.list({folder:'_types',text:true,cursor:page.cursor}),{reason:'cursor_stale'});
  });

  run('contract projections, filters, nested changes and mapped unset use one catalog',async({open})=>{
    const {client}=await open({data:{files:bookFiles},resident:true});
    const view=await client.getContract({path:card},contract);
    assert.deepEqual(view.fields,{title:'The Waves',finished:false,tags:['fiction']});
    const desc=await client.describe({definitions:true});
    assert.equal(desc.contracts[0].digest,view.contract.digest);
    assert.equal(desc.types[0].implements[0].digest,view.contract.implementationDigest);
    assert.equal(desc.contracts[0].schemas.record_schema.properties.title.type,'string');
    await assert.rejects(()=>client.update(view,{contract,patch:{other:true}}),
      {reason:'data_contract_field_unmapped',details:'/other'});
    const edited=await client.update(view,{contract,patch:{title:'Edited'},unset:['tags']});
    const {frontmatter}= (await edited.confirmed).records[0];
    assert.deepEqual(frontmatter.book,{name:'Edited',edition:1931});
    assert.equal(frontmatter.topics,undefined);
    assert.equal(frontmatter.shelf,'Window');
    await (await client.create({contract,path:'Cards/B.md',frontmatter:{title:'B',finished:true}})).confirmed;
    const orderBy=[{field:'title'}];
    const first=await client.queryContract(contract,{pageSize:1,orderBy});
    assert.equal(first.records[0].implementations[0].fields.title,'B');
    const next=await client.queryContract(contract,{pageSize:1,cursor:first.page.cursor,orderBy});
    assert.equal(next.page.records[0].id,view.id);
    assert.equal(next.records[0].implementations[0].fields.title,'Edited');
    const filtered=await client.queryContract(contract,{where:'finished == false'});
    assert.equal(filtered.records.length,1);
    assert.equal(filtered.records[0].id,view.id);
    await assert.rejects(()=>client.queryContract(contract,{where:'finished',cursor:first.page.cursor,orderBy}),
      {reason:'cursor_stale'});
    await assert.rejects(()=>client.getContract(view.id,{...contract,version:'1.0.1'}),{code:'not_found'});
  });
}
