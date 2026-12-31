// Uses the same unmodified production SDK tarball as the Editor suite.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture,hello,request} from './stdio-fixture.mjs';

const test=(name,fn)=>nodeTest(name,{timeout:60000},fn);
const include={document:true,body:true,links:true,effective:true,diagnostics:true};
const byPath={path:'a.md'};
const source='---\r\ntitle: One\r\nrank: 8\r\n---\r\nLine 1\r\n';
const link='---\ntitle: Two\nrank: 2\n---\nSee [[a]] and [[a|here]]\n';
const initial={'mdbase.yaml':'spec_version: "0.3.0"\nname: Folder\n','a.md':source,'b.md':link};
const fixture=(t,extra={})=>folderFixture(t,{...initial,...extra});

test('each SDK process gets its own thread budget', async t=>{
  const parent=process.env.BLOOD_THREADS;
  const f=fixture(t);
  for(const threads of [0,3,'4',null])await assert.rejects(f.open({threads}),{code:'invalid_input'});
  for(const threads of [1,2,4]){
    const host=await f.open({threads});
    assert.equal((await host.client.get(byPath,{include})).document,source);
    assert.equal(process.env.BLOOD_THREADS,parent);
    await host.close();
  }
});

test('negotiates a read-only session and follows a record by UUID across processes',async t=>{
  const f=fixture(t);
  const first=await f.open();
  const c=first.client;
  const id=c.hello.collection;
  assert.deepEqual(c.hello.version,{major:1,minor:3});
  assert.equal(c.hello.status.mode,'local_only');
  assert.equal(c.hello.grant.role,'viewer');
  assert.deepEqual(c.hello.grant.capabilities,['collection.read']);
  const a=await c.get(byPath,{include});
  assert.equal(a.document,source);
  assert.equal(a.revision,sdk.revisionOf(source));
  assert.equal(a.body,'Line 1\r\n');
  assert.deepEqual(a.effective,a.frontmatter);
  assert.deepEqual(a.diagnostics,[]);
  assert.deepEqual(a.state,{state:'confirmed',confirmedSeq:0});
  assert.equal((await c.get(a.id)).path,'a.md');
  assert.equal((await c.get(a.id)).document,undefined);
  assert.equal(await c.find({path:'missing.md'}),null);
  await assert.rejects(()=>f.open(),{code:'unavailable'});
  await first.close();
  const next=await f.open();
  assert.equal(next.client.hello.collection,id);
  assert.deepEqual(await next.client.get(a.id,{include}),a);
});

test('sort, projection and cursor continuation share the exact view and reject stale use',async t=>{
  const f=fixture(t);
  const first=await f.open({timezone:'Australia/Melbourne'});
  const c=first.client;
  const query={limit:1,select:['title'],order_by:[{field:'rank',direction:'asc'}]};
  const a=await c.query(query,{include});
  assert.deepEqual(a.columns,['title']);
  assert.equal(a.records[0].path,'b.md');
  assert.equal(a.records[0].values.title,'Two');
  assert.equal(a.records[0].body,'See [[a]] and [[a|here]]\n');
  assert.equal(a.totalCount,2);
  assert(a.hasMore&&a.cursor);
  const b=await c.query({...query,cursor:a.cursor},{include});
  assert.equal(b.records[0].path,'a.md');
  assert.equal(b.hasMore,false);
  assert.equal(b.cursor,undefined);
  const page=await c.query({where:'rank > 5',select:['rank']});
  assert.equal(page.records.length,1);
  assert.equal(page.records[0].values.rank,8);
  await assert.rejects(()=>c.query({...query,cursor:'invalid'}),{code:'invalid_request',reason:'cursor_invalid'});
  await assert.rejects(()=>c.query({...query,after:{}}),{code:'invalid_request'});
  await first.close();
  const next=await f.open();
  await assert.rejects(()=>next.client.query({...query,cursor:a.cursor}),{code:'invalid_request',reason:'cursor_stale'});
});

test('link resolution and paged backlinks include both occurrences from the source',async t=>{
  const f=fixture(t,{'c.md':'Also [[a]].'});
  const {client:c}=await f.open();
  const a=await c.get(byPath);
  const {resolutions}=await c.resolveLinks('b.md',['[[a]]','[[missing]]','https://example.org']);
  assert.deepEqual(resolutions.map(r=>r.kind),['record','not_found','invalid']);
  assert.equal(resolutions[0].target,a.id);
  const first=await c.backlinks(a,{limit:1,include});
  assert.equal(first.backlinks.length,1);
  assert.equal(first.backlinks[0].record.document,link);
  assert.deepEqual(first.backlinks[0].links.map(l=>l.raw),['[[a]]','[[a|here]]']);
  assert.equal(first.backlinks[0].record.links[0].resolution.target,a.id);
  assert(first.cursor);
  const last=await c.backlinks(a,{limit:1,include,cursor:first.cursor});
  assert.equal(last.backlinks[0].record.path,'c.md');
  assert.equal(last.cursor,undefined);
});

test('multiplexes concurrent requests, non-ASCII data and frames spanning pipe buffers',async t=>{
  const body='🦘Notes with tabs\tand lines.\n'.repeat(10000);
  const doc='---\ntitle: あ\nweight: 1.25\nnested: [true, null, {id: "55"}]\n---\n'+body;
  const {client:c}=await fixture(t,{'本.md':doc}).open();
  const results=await Promise.all(Array.from({length:50},(_,i)=>
    c.get({path:i%10===0?'本.md':i%2?'a.md':'b.md'},{include})));
  for(const [i,row] of results.entries()){
    if(i%10)assert.equal(row.document,i%2?source:link);
    else{
      assert.equal(row.body,body);
      assert.deepEqual(row.frontmatter,{title:'あ',weight:1.25,nested:[true,null,{id:'55'}]});
      assert.equal(row.revision,sdk.revisionOf(doc));
    }
  }
});

test('one-byte header fragments, a partial body and concatenated frames preserve IDs and problems',async t=>{
  const f=fixture(t);
  const child=spawn(binary,f.args,{stdio:['pipe','pipe','pipe']});
  const exited=once(child,'close');
  const input=hello([{major:1,minor:2}]);
  const replies=[],reader=new sdk.RecordReader();
  child.stdout.on('data',b=>{for(const part of reader.push(b))replies.push(sdk.wire.clientFrame.dec(sdk.decode(part)));});
  for(const byte of input.subarray(0,7)){
    child.stdin.write(Uint8Array.of(byte));
    await new Promise(resolve=>setTimeout(resolve,3));
  }
  child.stdin.end(Buffer.concat([input.subarray(7),request(112,'bogus'),request(18,'get_status')]));
  assert.equal((await exited)[0],0);
  assert.deepEqual(replies.map(r=>[r.kind,r.id]),[['response',0],['response',112],['response',18]]);
  assert.equal(sdk.wire.helloResult.dec(replies[0].result).version.minor,2);
  assert.equal(replies[1].problem.code,'upgrade_required');
  assert.equal(sdk.wire.syncStatus.dec(replies[2].result).mode,'local_only');
});

test('truncation, oversized declarations and malformed CBOR close the pipe and release the lease',async t=>{
  const f=fixture(t);
  for(const bytes of [[0],[0,0,0,3,1],[1,0,0,1],[0,0,0,0],[0,0,0,1,0xff],[0,0,0,1,0xa0]]){
    const r=spawnSync(binary,f.args,{input:Buffer.from(bytes),timeout:5000});
    assert.equal(r.status,1);
    assert.equal(r.stdout.length,0);
    assert.match(String(r.stderr),/frame|request/);
  }
  for(const args of [f.args.slice(2),[...f.args,'--json'],[...f.args,'--apply','--dry-run']]){
    const r=spawnSync(binary,args[0]==='-C'?['serve',...args]:args,{input:'',timeout:5000});
    assert.equal(r.status,1);
  }
  const {client}=await f.open();
  assert.equal((await client.get(byPath)).frontmatter.title,'One');
});


test('early exit, caller cancellation and type mistakes release their resources',async t=>{
  const f=fixture(t);
  await assert.rejects(()=>f.open({binary:join(f.folder,'not-a-binary')}),{code:'unavailable'});
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(()=>f.open({signal:abort.signal}),{name:'AbortError'});
  await assert.rejects(()=>f.open({apply:'false'}),TypeError);
  const host=await f.open();
  assert.equal((await host.client.getStatus()).mode,'local_only');
  await Promise.all([host.close(),host.close()]);
});

test('refuses unsupported versions and requests before hello without touching the Markdown',t=>{
  const f=fixture(t);
  for(const [input,code] of [[hello([{major:2,minor:0}]),'upgrade_required'],[request(9,'get_status'),'invalid_request']]){
    const other=spawnSync(binary,f.args,{input,timeout:5000});
    assert.equal(other.status,0);
    const frames=new sdk.RecordReader().push(other.stdout);
    assert.equal(frames.length,1);
    const response=sdk.wire.clientFrame.dec(sdk.decode(frames[0]));
    assert.equal(response.problem.code,code);
    assert.equal(f.read('a.md'),source);
  }
});

test('preflights report precise rewrites and broken links while leaving the source untouched',async t=>{
  const f=fixture(t);
  const {client:c}=await f.open({apply:true});
  const a=await c.get(byPath);
  const b=await c.get({path:'b.md'});
  const rename=await c.preflightRename(a,'new.md');
  assert.deepEqual(rename.rewrites,[
    {record:b.id,path:'b.md',from:'[[a]]',to:'[[new]]'},
    {record:b.id,path:'b.md',from:'[[a|here]]',to:'[[new|here]]'},
  ]);
  assert.deepEqual((await c.preflightDelete(a)).broken,['[[a]]','[[a|here]]'].map(raw=>
    ({record:b.id,path:'b.md',raw,target:a.id})));
  assert.equal((await c.get(a.id,{include})).document,source);
  assert.equal(f.read('a.md'),source);
  assert.equal(f.read('b.md'),link);
});

test('writes by UUID, previews link repair, journals referrers and retires deleted IDs',async t=>{
  const f=fixture(t);
  const host=await f.open({apply:true});
  const c=host.client;
  const a=await c.get(byPath,{include});
  const b=await c.get({path:'b.md'});
  const create=await c.create({path:'Notes/日本.md',frontmatter:{title:'🌿',tags:['a','b'],details:{flag:true}},
    body:'Link [[a]].\n'},{wait:'published',include});
  const made=(await create.published).records[0];
  assert.equal(made.frontmatter.title,'🌿');
  assert.equal(made.id,(await c.get({path:'Notes/日本.md'})).id);
  const page=await c.query({limit:1});
  const updated=await c.update(a,{bodyEdits:[[0,4,'Changed']],bodyBaseText:a.body,
    ifRevision:a.revision,patch:{title:'Edited'}},{include});
  const applied=(await updated.confirmed).records[0];
  assert.equal(applied.body,'Changed 1\r\n');
  assert.equal(applied.document,f.read('a.md'));
  assert.equal(applied.frontmatter.title,'Edited');
  assert.equal(applied.id,a.id);
  await assert.rejects(()=>c.query({limit:1,cursor:page.cursor}),{reason:'cursor_stale'});
  await assert.rejects((await c.update(a,{patch:{rank:0},ifRevision:a.revision})).confirmed,{code:'conflict',reason:'revision'});
  const preflight=await c.preflightRename(applied,'New.md');
  assert.equal(preflight.rewrites.length,3);
  assert.equal((await c.get(b.id,{include})).document,link);
  const moved=await c.rename(applied,'New.md',{updateRefs:true});
  assert.equal((await moved.published).records[0].path,'New.md');
  assert.equal((await c.get(b.id,{include})).document,link.replaceAll('[[a','[[New'));
  assert.equal(f.read('Notes/日本.md').includes('[[New]]'),true);
  assert.equal((await c.receipt(updated.mutationId)).records[0].path,'a.md');
  assert.equal((await c.awaitReceipt(updated.mutationId)).records[0].revision,applied.revision);
  const removed=await c.delete(made.id);
  assert.deepEqual((await removed.confirmed).records,[]);
  assert.equal(await c.find(made.id),null);
  await host.close();
  const next=(await f.open()).client;
  assert.equal((await next.get(a.id)).path,'New.md');
  assert.equal((await next.get(b.id,{include})).links[0].resolution.target,a.id);
  assert.equal(await next.find(made.id),null);
  await assert.rejects(()=>next.receipt(sdk.uuidv7()),{code:'not_found'});
});

test('an accepted ID is retry-safe even when the next call comes from a fresh process',async t=>{
  const f=fixture(t);
  const first=await f.open({apply:true});
  const c=first.client;
  const a=await c.get(byPath);
  const mutationId=sdk.uuidv7();
  const ops=[{kind:'update',id:a.id,patch:new Map([['title','First']]),ifRevision:a.revision}];
  const preview=await c.submit(ops,{mutationId,dryRun:true,include});
  assert.equal(preview.receipt.state,'pending');
  for(const k of ['seq','status','published'])assert.equal(preview.receipt[k],undefined);
  assert.equal(preview.receipt.records[0].frontmatter.title,'First');
  assert.equal(f.read('a.md'),source);
  await assert.rejects(()=>c.receipt(mutationId),{code:'not_found'});
  const committed=await (await c.submit(ops,{mutationId,include})).published;
  assert.equal(committed.state,'confirmed');
  assert.equal(committed.published,'published');
  assert.equal(committed.records[0].document,f.read('a.md'));
  const current=(await c.get(a.id,{include}));
  const tx=await c.submit([{kind:'document',id:a.id,base:{path:'a.md',doc:current.document},
    new:{path:'a.md',doc:current.document+'More\n'},ifRevision:current.revision}]);
  await tx.confirmed;
  const original=await c.receipt(mutationId);
  assert.equal(original.records[0].document,current.document);
  assert.deepEqual((await c.submit(ops,{mutationId})).receipt,original);
  const latest=f.read('a.md');
  assert.equal(latest,current.document+'More\n');
  await first.close();
  const next=(await f.open({apply:true})).client;
  const compact=await next.receipt(mutationId);
  assert.deepEqual(compact,{state:'confirmed',mutation:mutationId,status:'applied',published:'published'});
  assert.deepEqual((await next.submit(ops,{mutationId})).receipt,compact);
  await assert.rejects(()=>next.submit([{kind:'delete',id:a.id}],{mutationId}),{code:'conflict',reason:'mutation_reused'});
  assert.equal(f.read('a.md'),latest);
  assert.equal((await next.get(a.id,{include})).document,latest);
});

function sendRaw(f,requests,apply){
  const input=Buffer.concat([hello([{major:1,minor:3}]),...requests]);
  const child=spawnSync(binary,[...f.args,...apply?['--apply']:[]],{input,timeout:8000,maxBuffer:4*1024*1024});
  assert.equal(child.status,0,String(child.stderr));
  const responses=new sdk.RecordReader().push(child.stdout).map(b=>sdk.wire.clientFrame.dec(sdk.decode(b)));
  assert.equal(responses.length,requests.length+1);
  assert.ok(responses[0].result);
  return responses.slice(1);
}

test('the binary enforces viewer grants and never ignores unknown preconditions',async t=>{
  const f=fixture(t);
  const first=await f.open();
  const a=await first.client.get(byPath);
  await assert.rejects(()=>first.client.delete(a),{code:'forbidden'});
  await first.close();
  const make=()=>sdk.wire.submitParams.enc({mutationId:sdk.uuidv7(),ops:[{kind:'delete',id:a.id}]});
  const dry=make();
  dry.set(6,true);
  for(const args of [f.args,[...f.args,'--write-check=events']]){
    const [preview,refused]=sendRaw({args},[request(1,'submit',dry),request(2,'submit',make())],false);
    assert.equal(sdk.wire.submitResult.dec(preview.result)[0].preflight.broken.length,2);
    assert.equal(refused.problem.code,'forbidden');
    assert.equal(refused.problem.reason,'read_only');
    assert.equal(f.read('a.md'),source);
  }
  const mistakes=[p=>p.set(21,true),p=>p.get(0)[0].set(4,true),p=>p.get(0)[0].set(3,'wrong'),
    p=>p.get(0)[0].set(3,new Uint8Array(31)),p=>p.set(1,new Uint8Array(32)),
    p=>p.set(0,[]),p=>p.set(4,true),p=>p.set(11,new Uint8Array(64)),p=>p.set(6,'false'),p=>p.set(9,99)];
  const bad=sendRaw(f,mistakes.map((corrupt,i)=>{
    const p=make();
    corrupt(p);
    return request(i+1,'submit',p);
  }),true);
  for(const reply of bad)assert.ok(['invalid_request','upgrade_required'].includes(reply.problem?.code),String(reply.id));
  assert.equal(f.read('a.md'),source);
  assert.equal(f.read('b.md'),link);
});

test('a later stale guard rejects the whole batch and a correction uses a fresh mutation ID',async t=>{
  const f=fixture(t);
  const {client:c}=await f.open({apply:true});
  const a=await c.get(byPath);
  const b=await c.get({path:'b.md'});
  const id=sdk.uuidv7(),mutationId=sdk.uuidv7();
  const ops=[
    {kind:'create',id,path:'New.md',body:'A new note.'},
    {kind:'update',id:a.id,patch:new Map([['rank',17]]),ifRevision:a.revision},
    {kind:'delete',id:b.id,ifRevision:a.revision},
  ];
  const refused=await c.submit(ops,{mutationId});
  assert.equal(refused.receipt.state,'rejected');
  await assert.rejects(refused.confirmed,{code:'conflict',reason:'revision'});
  assert.deepEqual(await c.receipt(mutationId),refused.receipt);
  assert.equal(await c.find(id),null);
  assert.equal((await c.get(a.id)).frontmatter.rank,8);
  assert.equal(f.read('a.md'),source);
  assert.equal(f.read('b.md'),link);
  assert.throws(()=>f.read('New.md'),{code:'ENOENT'});
  ops[2].ifRevision=b.revision;
  assert.deepEqual((await c.submit(ops,{mutationId})).receipt,refused.receipt);
  assert.equal(await c.find(id),null);
  const committed=await (await c.submit(ops,{mutationId:sdk.uuidv7()})).published;
  assert.deepEqual(committed.records.map(r=>r.id),[id,a.id]);
  assert.equal(committed.records[1].frontmatter.rank,17);
  assert.equal((await c.get(id)).path,'New.md');
  assert.equal((await c.get(a.id)).frontmatter.rank,17);
  assert.equal(await c.find(b.id),null);
  assert.throws(()=>f.read('b.md'),{code:'ENOENT'});
});

for(const writeCheck of ['folder','events'])test(writeCheck+' protection rejects edited targets, other files and no-op saves without holding the draft',async t=>{
  const f=fixture(t);
  const {client:c}=await f.open({apply:true,writeCheck});
  const a=await c.get(byPath);
  for(const [path,patch,edit] of [
    ['b.md',{title:'One'},'Unrelated edit'],
    ['b.md',{rank:0},'Another edit'],
    ['a.md',{rank:0},'Updated outside'],
  ]){
    const prior=await c.query({limit:1});
    f.write(path,edit);
    const mutationId=sdk.uuidv7();
    const ops=[{kind:'update',id:a.id,patch:new Map(Object.entries(patch))}];
    await assert.rejects(()=>c.submit(ops,{mutationId}),{code:'conflict',reason:'concurrent_modification'});
    await assert.rejects(()=>c.receipt(mutationId),{code:'not_found'});
    assert.equal(f.read(path),edit);
    if(path==='b.md')assert.equal(f.read('a.md'),source);
    assert.equal((await c.get({path},{include})).document,edit);
    await assert.rejects(()=>c.query({limit:1,cursor:prior.cursor}),{reason:'cursor_stale'});
    assert.equal((await c.getStatus()).holds,0);
  }
});

test('notifications preserve SDK write receipts, replay and unrelated edits across reopening',async t=>{
  const f=fixture(t);
  for(const writeCheck of ['targets',false,[],null,'event'])await assert.rejects(
    ()=>f.open({apply:true,writeCheck}),{code:'invalid_input'});
  for(const flag of ['--write-check=targets','--write-check=','--write-check=event']){
    const rejected=spawnSync(binary,[...f.args,'--apply',flag],{encoding:'utf8'});
    assert.notEqual(rejected.status,0);
    assert.match(rejected.stderr,/write-check/);
  }
  const host=await f.open({apply:true,writeCheck:'events'});
  const c=host.client;
  const {id}=await c.get(byPath);
  let last;
  for(let rank=1;rank<=4;rank++){
    const mutationId=sdk.uuidv7();
    const ops=[{kind:'update',id,patch:new Map([['rank',rank]])}];
    const submitted=await c.submit(ops,{mutationId,include});
    const applied=await submitted.published;
    assert.equal(applied.records[0].frontmatter.rank,rank);
    assert.equal(applied.records[0].document,f.read('a.md'));
    assert.equal((await c.receipt(mutationId)).published,'published');
    last={ops,mutationId};
  }
  const saved=f.read('a.md');
  f.write('incoming/new.md','outside writer');
  const mutationId=sdk.uuidv7();
  const ops=[{kind:'update',id,patch:new Map([['rank',5]])}];
  await assert.rejects(()=>c.submit(ops,{mutationId}),{code:'conflict',reason:'concurrent_modification'});
  await assert.rejects(()=>c.receipt(mutationId),{code:'not_found'});
  assert.equal(f.read('incoming/new.md'),'outside writer');
  assert.equal(f.read('a.md'),saved);
  await host.close();
  const {client:next}=await f.open({apply:true});
  assert.equal((await next.receipt(last.mutationId)).status,'applied');
  assert.equal((await (await next.submit(last.ops,{mutationId:last.mutationId})).published).published,'published');
  assert.equal(f.read('a.md'),saved);
  assert.equal((await next.get({path:'incoming/new.md'},{include})).body,'outside writer');
  const accepted=await (await next.submit(ops,{mutationId,include})).published;
  assert.equal(accepted.records[0].id,id);
  assert.equal(accepted.records[0].frontmatter.rank,5);
});

test('a viewer cannot change the journal mode, and a writer can return to rollback journaling',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const f=fixture(t);
  const file=join(f.folder,'.mdbase','blood','blood-v1.sqlite');
  for(const stateJournal of ['off','memory','delete;',true,null]){
    await assert.rejects(()=>f.open({apply:true,stateJournal}),{code:'invalid_input'});
  }
  await assert.rejects(()=>f.open({stateJournal:'wal'}),{code:'invalid_input'});
  for(const args of [['--state-journal','wal'],['--apply','--state-journal','off']]){
    const p=spawnSync(binary,[...f.args,...args],{encoding:'utf8',timeout:10000});
    assert.notEqual(p.status,0);
    assert.match(p.stderr,/state-journal/);
  }
  for(const [stateJournal,expected] of [['wal','wal'],[undefined,'wal'],['delete','delete']]){
    const opened=await f.open({apply:!!stateJournal,stateJournal});
    assert.equal((await opened.client.get(byPath,{include})).document,source);
    await opened.close();
    const db=new DatabaseSync(file,{readOnly:true});
    try{assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,expected);}
    finally{db.close();}
  }
});

const probe=process.env.MDBASE_DATA_PROBE;
if(probe)for(const recovery of ['stdio','wasm']){
  for(const stateJournal of [undefined,'wal'])test(
    'kill a real SDK submit with '+(stateJournal??'default')+' state, recover with '+recovery+' and retry once',async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    const {DatabaseSync}=await import('node:sqlite');
    const before=['before-prepare','prepared','published','backup-0','backup-1','install-1','install-2','backup-3'];
    const after=['committed','release-new','retired','before-identity','during-identity','before-commit','identity'];
    for(const point of before.concat(after)){
      const f=fixture(t,{'d.md':'To delete.'});
      const setup=await f.open({apply:!!stateJournal,stateJournal});
      const a=await setup.client.get(byPath);
      const b=await setup.client.get({path:'b.md'});
      const d=await setup.client.get({path:'d.md'});
      const params={mutationId:sdk.uuidv7(),ops:[
        {kind:'rename',id:a.id,from:'a.md',to:'c.md',updateRefs:true,ifRevision:a.revision},
        {kind:'delete',id:d.id,ifRevision:d.revision},
      ]};
      await setup.close();
      const input=Buffer.concat([hello([{major:1,minor:3}]),request(3,'submit',sdk.wire.submitParams.enc(params))]);
      const child=spawnSync(probe,[...f.args,'--apply'],{
        input,timeout:15000,env:{...process.env,MDBASE_TEST_KILL_AFTER:point},
      });
      assert.equal(child.signal,'SIGKILL',point+': '+child.stderr);
      const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
      let captured;
      try{
        assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,stateJournal??'delete');
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        const pending=db.prepare('SELECT payload FROM pending').get();
        if(!['before-prepare','identity'].includes(point)){
          const receipt=JSON.parse(pending.payload).delta.client_receipt;
          assert.equal(receipt.mutation,params.mutationId,point);
          captured=receipt.clock_ms;
          assert(Number.isSafeInteger(captured)&&captured>0,point);
          assert.doesNotMatch(pending.payload,/Line 1|To delete|See \[\[a/);
        }
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM client_receipts').get().n,point==='identity'?1:0,point);
      }finally{db.close()}
      if(recovery==='wasm'){
        const other=await LocalFolder.open(f.folder,null,{backend:'wasm'});
        await other.close();
      }
      const next=await f.open({apply:true});
      const c=next.client;
      const recovered=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
      try{
        const hasClock=recovered.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='client_clock'").get();
        if(before.includes(point))assert.equal(hasClock,undefined,point);
        else{
          const {time}=recovered.prepare('SELECT captured AS time FROM client_clock WHERE slot=1').get();
          assert(Number.isSafeInteger(time)&&time>0,point);
          if(captured!==undefined)assert.equal(time,captured,point);
        }
      }finally{recovered.close()}
      if(before.includes(point)){
        assert.equal((await c.get(a.id)).path,'a.md',point);
        assert.equal((await c.get(d.id)).path,'d.md',point);
        assert.equal(f.read('b.md'),link,point);
        await assert.rejects(()=>c.receipt(params.mutationId),{code:'not_found'});
      }else{
        assert.equal((await c.get(a.id)).path,'c.md',point);
        assert.equal(await c.find(d.id),null,point);
        assert.equal(f.read('b.md'),link.replaceAll('[[a','[[c'),point);
        assert.equal((await c.receipt(params.mutationId)).state,'confirmed',point);
      }
      const retried=await c.submit(params.ops,{mutationId:params.mutationId});
      assert.equal((await retried.published).status,'applied',point);
      assert.equal((await c.get(a.id)).path,'c.md',point);
      assert.equal(await c.find(d.id),null,point);
      assert.equal((await c.get(b.id,{include})).document,link.replaceAll('[[a','[[c'),point);
      await next.close();
    }
  });
}

async function until(predicate,name){
  const deadline=Date.now()+10000;
  while(!predicate()){
    if(Date.now()>deadline)assert.fail('Missing '+name);
    await new Promise(resolve=>setTimeout(resolve,15));
  }
}

test('a live query follows a guarded save, outside edit, nested create and delete with no host refresh calls',async t=>{
  const f=fixture(t);
  const {client:c}=await f.open({apply:true});
  const events=[],batches=[];
  const start=await c.changes();
  const live=c.live({order_by:[{field:'rank',direction:'asc'}]},{include});
  const stop=c.watchChanges(page=>batches.push(page),{cursor:start.cursor});
  live.subscribe((_,update)=>{if(update)events.push(update)});
  try{
    await Promise.all([live.ready,stop.ready]);
    assert.deepEqual(live.records.map(r=>r.path),['b.md','a.md']);
    assert.equal(events[0].kind,'snapshot');
    const original=live.records[1];
    const w=await c.update(original,{patch:{rank:1},ifRevision:original.revision});
    await w.published;
    await until(()=>events.length===2,'ordered query diff');
    assert.deepEqual(live.records.map(r=>r.path),['a.md','b.md']);
    assert.equal(events[1].kind,'diff');
    assert.deepEqual(events[1].changed.map(r=>r.id),[original.id]);
    assert.deepEqual(events[1].order,live.records.map(r=>r.id));
    f.write('b.md','---\nrank: 7\n---\nWritten by another editor');
    await until(()=>live.records[1]?.body==='Written by another editor','new body from outside');
    assert.equal(events[2].order,undefined);
    f.write('Folder/Third.md','---\nrank: 3\n---\nThird\n');
    await until(()=>live.records.length===3,'external note');
    const third=live.records[1];
    assert.equal(third.path,'Folder/Third.md');
    assert.deepEqual(events[3].added.map(r=>r.id),[third.id]);
    await (await c.delete(third.id)).confirmed;
    await until(()=>live.records.length===2,'removed record');
    assert.deepEqual(events[4].removed,[third.id]);
    await until(()=>batches.flatMap(b=>b.changes).length===4,'all feed entries');
    assert.deepEqual(batches.flatMap(b=>b.changes).map(r=>[r.path,r.kind]),
      [['a.md','put'],['b.md','put'],['Folder/Third.md','put'],['Folder/Third.md','remove']]);
    await live.setQuery({where:'rank > 4'});
    await until(()=>live.records.length===1,'replacement subscription');
    assert.equal(live.records[0].path,'b.md');
  }finally{stop();live.close()}
});

test('query diffs include changed resolutions, and a server-side unsubscribe stops delivery',async t=>{
  const f=fixture(t,{'x.md':'See [[Missing]].\n'});
  const h=await f.open({apply:true});
  const c=h.client;
  const events=[];
  const live=c.live({},{include});
  live.subscribe((_,event)=>{if(event)events.push(event)});
  try{
    await live.ready;
    const x=live.records.find(r=>r.path==='x.md');
    assert.equal(x.links[0].resolution.kind,'not_found');
    f.write('Missing.md','Resolved');
    await h.refresh();
    await until(()=>events.length===2,'new resolution');
    assert.deepEqual(events[1].changed.map(r=>r.id),[x.id]);
    assert.equal(events[1].changed[0].revision,x.revision);
    assert.equal(events[1].changed[0].links[0].resolution.target,events[1].added[0].id);
    await h.refresh();
    await h.refresh();
    assert.equal(events.length,2);
  }finally{live.close()}
  await (await c.create({path:'More.md',body:'After'})).confirmed;
  await h.refresh();
  assert.equal(events.length,2);
});

test('the change cursor can split a rename batch and resets on a different host epoch',async t=>{
  const f=fixture(t);
  const h=await f.open({apply:true});
  const c=h.client;
  const start=await c.changes();
  const a=await c.get(byPath);
  await (await c.rename(a,'new.md',{updateRefs:true})).confirmed;
  const first=await c.changes({cursor:start.cursor,limit:1});
  const second=await c.changes({cursor:first.cursor,limit:1});
  assert.equal(first.changes.length,1);
  assert.equal(second.changes.length,1);
  assert.equal(first.changes[0].version,second.changes[0].version);
  assert.deepEqual([first.changes[0].path,second.changes[0].path].sort(),['b.md','new.md']);
  assert.deepEqual((await c.changes({cursor:second.cursor})).changes,[]);
  await assert.rejects(()=>c.changes({limit:0}),{code:'invalid_request'});
  await h.close();
  const next=(await f.open()).client;
  assert.equal((await next.changes({cursor:second.cursor})).reset,true);
});

const taskDoc=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');
test('reads schema, hints, typed resources and validation diagnostics through the SDK',async t=>{
  const f=fixture(t,{
    '_types/task.md':taskDoc,
    '_types/other.md':taskDoc.replace('name: task','name: other').replace('type: task','type: other'),
    'Broken.md':'---\ntype: task\ntitle: Errand\nstatus: invalid\n---\n',
  });
  const {client:c}=await f.open({apply:true});
  assert.ok(c.hello.features.includes('validate-page-v1'));
  const compact=await c.describe();
  assert.equal(compact.types.length,2);
  assert.equal(compact.types[0].definition,undefined);
  const info=await c.describe({definitions:true});
  const task=info.types.find(t=>t.name==='task');
  assert.equal(task.revision,sdk.revisionOf(taskDoc));
  assert.equal(task.definition.kind,'mdbase.type');
  assert.equal(task.schema.properties.due.format,'date');
  const typing=await c.describeTyping(['task'],['due','created','title','sub.due']);
  assert.deepEqual(typing.fields.map(f=>f.hint),['date','date_time','none','none']);
  const a=await c.get(byPath);
  const bad=await c.get({path:'Broken.md'});
  const results=await c.validate({refs:[bad,a.id,{path:'Broken.md'}]});
  assert.deepEqual(results.map(r=>r.id),[bad.id,a.id,bad.id]);
  assert.equal(results[0].revision,bad.revision);
  assert.equal(results[0].issues[0].tier,'single_record');
  assert.equal(results[0].issues[0].code,'schema_enum');
  assert.equal((await c.validate()).length,3);
  const first=await c.resources.list({folder:'_types',text:true,limit:1});
  assert.equal(first.complete,false);
  assert.equal(first.resources[0].state,'confirmed');
  const end=await c.resources.list({folder:'_types',text:true,cursor:first.cursor});
  assert.equal(end.complete,true);
  assert.equal(end.resources[0].path,'_types/task.md');
  assert.equal(end.resources[0].text,taskDoc);
  await assert.rejects(()=>c.resources.list({text:true,cursor:first.cursor}),{reason:'cursor_stale'});
  await (await c.update(a,{patch:{title:'New'}})).confirmed;
  await assert.rejects(()=>c.validate({refs:[a]}),{reason:'record_validation_stale'});
  await assert.rejects(()=>c.resources.list({folder:'_types',text:true,cursor:first.cursor}),{reason:'cursor_stale'});
});

test('whole collection validation crosses the 1000-record page boundary without repeats or gaps',async t=>{
  const more=Object.fromEntries(Array.from({length:1001},(_,i)=>['docs/'+i+'.md','Note '+i]));
  const f=fixture(t,more);
  const {client:c}=await f.open();
  const rows=await c.validate();
  assert.equal(rows.length,1003);
  assert.equal(new Set(rows.map(row=>row.id)).size,rows.length);
  assert.equal(new Set(rows.map(row=>row.path)).size,rows.length);
  assert.ok(rows.every((row,i)=>!i||row.id>rows[i-1].id));
});

test('definition creation, replacement and deletion honor revision guards and recompile the catalog',async t=>{
  const f=fixture(t);
  const h=await f.open({apply:true});
  const c=h.client;
  const created=await c.createType(taskDoc);
  assert.equal((await created.write.published).state,'confirmed');
  assert.equal(created.path,'_types/task.md');
  assert.equal(f.read(created.path),taskDoc);
  const initial=await c.resources.get(created.path);
  assert.equal(initial.size,Buffer.byteLength(taskDoc));
  assert.equal(initial.text,taskDoc);
  await assert.rejects(()=>c.createType(taskDoc),{code:'conflict',reason:'type_conflict'});
  await assert.rejects((await c.resources.put(created.path,taskDoc,{mustNotExist:true})).confirmed,{code:'conflict',reason:'path_taken'});
  await assert.rejects((await c.resources.put(created.path,'---\nbad: true\n---\n',{baseRevision:initial.revision})).confirmed,{code:'invalid_record'});
  assert.equal(f.read(created.path),taskDoc);
  const edited=taskDoc+'\nExtra documentation.\n';
  await (await c.resources.put(created.path,edited,{baseRevision:initial.revision})).published;
  assert.equal((await c.describe()).types[0].revision,sdk.revisionOf(edited));
  await assert.rejects((await c.resources.delete(created.path,{baseRevision:initial.revision})).confirmed,{code:'conflict',reason:'revision'});
  await assert.rejects(()=>c.resources.delete('mdbase.yaml'),{code:'invalid_request'});
  await h.close();
  const next=(await f.open({apply:true})).client;
  const type=await next.resources.get(created.path);
  assert.equal(type.text,edited);
  await (await next.resources.delete(created.path,{baseRevision:type.revision})).published;
  assert.deepEqual((await next.describe()).types,[]);
  assert.throws(()=>f.read(created.path),{code:'ENOENT'});
  await assert.rejects(()=>next.resources.get(created.path),{code:'not_found'});
});

function typedSubmission(value){
  return [
    {kind:'resource_put',path:'_types/task.md',doc:taskDoc,mustNotExist:true},
    {kind:'create',id:sdk.uuidv7(),path:'Tasks/Try.md',body:'Test',
      frontmatter:new Map([['type','task'],['title','Try'],['status',value]])},
  ];
}

test('a batch can define a type and use it immediately, including lifecycle defaults and rollback',async t=>{
  const f=fixture(t);
  const h=await f.open({apply:true});
  const c=h.client;
  await assert.rejects((await c.submit(typedSubmission('invalid'))).confirmed,error=>
    error.code==='invalid_record'&&error.issues?.some(issue=>issue.code==='schema_enum'));
  assert.deepEqual((await c.describe()).types,[]);
  assert.throws(()=>f.read('_types/task.md'),{code:'ENOENT'});
  assert.throws(()=>f.read('Tasks/Try.md'),{code:'ENOENT'});
  const ops=typedSubmission('open');
  const w=await c.submit(ops,{include});
  const receipt=await w.published;
  const [note]=receipt.records;
  assert.equal(note.id,ops[1].id);
  assert.deepEqual(note.types,['task']);
  assert.ok(note.frontmatter.created);
  assert.equal(note.document,f.read('Tasks/Try.md'));
  assert.equal((await c.describe()).types[0].name,'task');
  await h.close();
  const next=(await f.open({apply:true})).client;
  assert.equal((await next.get(note.id)).revision,note.revision);
  const retry=await next.submit(ops,{mutationId:w.mutationId});
  assert.equal((await retry.published).status,'applied');
});

async function recoverResourceBatch(t,operations,verify,afterRetry,{source='api',extra={}}={}){
  const {LocalFolder}=await import('../../lib/local-folder.mjs');
  for(const backend of ['wasm','stdio'])for(const point of ['prepared','install-0','install-1','committed','during-identity','identity']){
    const f=fixture(t,extra);
    const params={source,mutationId:sdk.uuidv7(),ops:operations()};
    const input=Buffer.concat([hello([{major:1,minor:3}]),request(1,'submit',sdk.wire.submitParams.enc(params))]);
    const child=spawnSync(probe,[...f.args,'--apply'],{input,timeout:15000,env:{...process.env,MDBASE_TEST_KILL_AFTER:point}});
    assert.equal(child.signal,'SIGKILL',point+': '+child.stderr);
    if(backend==='wasm'){
      const other=await LocalFolder.open(f.folder,null,{backend});
      await other.close();
    }
    const next=await f.open({apply:true});
    const c=next.client;
    const committed=['committed','during-identity','identity'].includes(point);
    await verify(f,c,params.ops,committed,point);
    if(committed)assert.equal((await c.receipt(params.mutationId)).state,'confirmed');
    else await assert.rejects(()=>c.receipt(params.mutationId),{code:'not_found'});
    const w=await c.submit(params.ops,{source,mutationId:params.mutationId});
    assert.equal((await w.published).state,'confirmed');
    await afterRetry(f,c,params.ops);
    await next.close();
  }
}

if(probe)test('a two-document external import and its receipt survive interruptions in either host',async t=>{
  const operations=()=>['One','Two'].map(name=>({
    kind:'document',id:sdk.uuidv7(),
    new:{path:name+'.md',doc:"---\r\ntype: task\r\ntitle: '"+name+"' # retain\r\nstatus: outside\r\n---\r\n☃"},
  }));
  const verify=async(f,c,ops,committed,point)=>{
    for(const op of ops){
      const found=await c.find(op.id,{include});
      if(!committed){
        assert.equal(found,null,point);
        assert.throws(()=>f.read(op.new.path),{code:'ENOENT'});
      }else{
        assert.equal(found.document,op.new.doc,point);
        assert.equal(found.revision,sdk.revisionOf(op.new.doc),point);
        assert.equal(f.read(op.new.path),op.new.doc,point);
      }
    }
  };
  await recoverResourceBatch(t,operations,verify,(f,c,ops)=>verify(f,c,ops,true,'retry'),
    {source:'external',extra:{'_types/task.md':taskDoc}});
});

if(probe)test('a definition and its first typed note recover together in either host',async t=>{
  await recoverResourceBatch(t,()=>typedSubmission('open'),async(f,c,ops,committed,point)=>{
    assert.equal((await c.describe()).types.length,committed?1:0,point);
    assert.equal(!!await c.find(ops[1].id),committed,point);
  },async(f,c,ops)=>{
    assert.equal(f.read('_types/task.md'),taskDoc);
    assert.deepEqual((await c.get(ops[1].id)).types,['task']);
  });
});

const bookType=readFileSync(new URL('../../examples/packs/reading/v1/types/book.md',import.meta.url),'utf8');
const bookPath='_types/book.md',lockPath='mdbase.lock.yaml',installOptions={installedBy:'dev.example.books'};
const readingPack=(document=bookType,version='1.0.0')=>({
  manifest:{kind:'mdbase.type-pack',id:'dev.mdbase.reading',version,resources:[
    {kind:'type',mode:'managed',source:'book.md',target:bookPath,digest:sdk.revisionOf(document)},
  ]},
  resources:[{source:'book.md',document}],
});

test('a reviewed pack installs atomically and rejects an upgrade after an outside edit',async t=>{
  const f=fixture(t);
  const host=await f.open({apply:true});
  const {typePacks}=host.client;
  const plan=await typePacks.plan(readingPack(),installOptions);
  assert.equal(plan.status,'install');
  assert.equal(plan.canApply,true);
  assert.deepEqual(plan.summary.create,[bookPath]);
  for(const path of [bookPath,lockPath])assert.throws(()=>f.read(path),{code:'ENOENT'});
  const result=await typePacks.apply(plan,{wait:'confirmed'});
  assert.equal(result.outcome,'applied');
  assert.equal(result.receipt.installedBy,installOptions.installedBy);
  assert.equal(f.read(bookPath),bookType);
  const originalLock=f.read(lockPath);
  assert.equal(sdk.revisionOf(originalLock),plan.lock.digest);
  const current=await typePacks.plan(readingPack(),installOptions);
  assert.deepEqual(current.current,result.receipt);
  assert.equal((await typePacks.apply(current)).outcome,'already_current');
  const next=bookType+'Updated.\n';
  const pack=readingPack(next,'2.0.0');
  const upgrade=await typePacks.plan(pack,installOptions);
  assert.equal(upgrade.status,'upgrade');
  const changed=bookType+'Changed elsewhere.\n';
  f.write(bookPath,changed);
  for(const refresh of [false,true]){
    if(refresh)await host.refresh();
    await assert.rejects(()=>typePacks.apply(upgrade),{code:'conflict',reason:'concurrent_modification'});
    assert.equal(f.read(lockPath),originalLock);
    assert.equal(f.read(bookPath),changed);
  }
  const conflict=await typePacks.plan(pack,installOptions);
  assert.equal(conflict.canApply,false);
  assert.deepEqual(conflict.adoptable,{[bookPath]:sdk.revisionOf(changed)});
  const reviewed=await typePacks.plan(pack,{...installOptions,adopt:conflict.adoptable});
  assert.equal((await typePacks.apply(reviewed)).outcome,'applied');
  await host.close();
  const other=(await f.open()).client;
  assert.equal((await other.typePacks.plan(pack,installOptions)).status,'current');
  assert.equal((await other.resources.get(bookPath)).text,next);
  assert.equal(sdk.revisionOf(f.read(lockPath)),reviewed.lock.digest);
});

if(probe)test('a pack lock and definition recover together after interruption in either folder host',async t=>{
  const host=await fixture(t).open({apply:true});
  const {client}=host;
  const plan=await client.typePacks.plan(readingPack(),installOptions);
  const submit=client.submit.bind(client);
  let operations;
  client.submit=(ops,options)=>{operations=ops;return submit(ops,options)};
  await client.typePacks.apply(plan,{wait:'confirmed'});
  await host.close();
  assert.deepEqual(operations.map(x=>x.path),[bookPath,lockPath]);
  await recoverResourceBatch(t,()=>operations,async(f,c,ops,committed,point)=>{
    for(const op of ops){
      if(committed)assert.equal(f.read(op.path),op.doc,point);
      else assert.throws(()=>f.read(op.path),{code:'ENOENT'});
    }
  },async(f,c)=>{
    assert.equal((await c.typePacks.plan(readingPack(),installOptions)).status,'current');
  });
});

async function heldFixture(t){
  const {Collection}=await import('../../lib/local.mjs');
  const f=fixture(t);
  const local=await Collection.open(f.folder,{backend:'wasm'});
  try{
    const a=await local.get('a.md');
    f.write('a.md','outside\n');
    await local.replace(a,'accepted\n',{ifRevision:a.revision});
    assert.equal((await local.holds()).length,1);
    return {f,a};
  }finally{await local.close()}
}

test('the SDK sees both sides of a Wasm hold and publishes all five resolution choices',async t=>{
  for(const how of ['keep_mine','take_theirs','use','delete','keep_both']){
    const {f,a}=await heldFixture(t);
    const h=await f.open({apply:true});
    const c=h.client;
    assert.deepEqual(await c.pendingWrites(),[]);
    assert.deepEqual(await c.listConflicts(),[]);
    assert.equal((await c.getStatus()).holds,1);
    const [held]=await c.listHolds();
    assert.equal(held.id,a.id);
    assert.equal(held.mine,'outside\n');
    assert.equal(held.theirs,'accepted\n');
    const record=await c.get(a.id,{include});
    assert.equal(record.document,held.theirs);
    assert.deepEqual(record.state.hold,{id:a.id,reason:'unknown_provenance'});
    await assert.rejects(()=>c.update(a.id,{body:'skips hold'}),{code:'conflict',reason:'unresolved_hold'});
    const changes=[];
    const off=c.onHolds(rows=>changes.push(rows));
    try{
      await until(()=>changes.some(rows=>rows.length===1),'hold subscription');
      const w=await c.resolveHold(a.id,how,how==='use'?'chosen\n':undefined);
      assert.equal((await w.published).state,'confirmed');
      assert.equal((await c.receipt(w.mutationId)).published,'published');
      await until(()=>changes.at(-1)?.length===0,'hold resolution');
      assert.equal((await c.getStatus()).holds,0);
      assert.deepEqual(await c.listHolds(),[]);
    }finally{off()}
    await h.close();
    const next=(await f.open()).client;
    const expected=how==='keep_mine'?held.mine:how==='use'?'chosen\n':held.theirs;
    if(how==='delete'){
      assert.equal(await next.find(a.id),null);
      assert.throws(()=>f.read('a.md'),{code:'ENOENT'});
    }else{
      assert.equal((await next.get(a.id,{include})).document,expected,how);
      assert.equal(f.read('a.md'),expected,how);
    }
    if(how==='keep_both'){
      const {records}=await next.query({},{include});
      assert.equal(records.length,3);
      assert.ok(records.some(r=>r.document===held.mine&&r.id!==a.id));
    }
  }
});

test('resolving a hold cannot overwrite an unseen outside revision, even after another read caused a rescan',async t=>{
  const {f,a}=await heldFixture(t);
  const viewer=await f.open();
  await assert.rejects(()=>viewer.client.resolveHold(a.id,'take_theirs'),{code:'forbidden'});
  await viewer.close();
  const h=await f.open({apply:true});
  const c=h.client;
  const [held]=await c.listHolds();
  assert.equal(held.mine,'outside\n');
  f.write('a.md','outside again\n');
  await assert.rejects(()=>c.resolveHold(a.id,'take_theirs'),{code:'conflict'});
  assert.equal(f.read('a.md'),'outside again\n');
  await h.refresh();
  await assert.rejects(()=>c.resolveHold(a.id,'take_theirs'),{code:'conflict',reason:'hold_changed'});
  assert.equal(f.read('a.md'),'outside again\n');
  assert.equal((await c.listHolds())[0].mine,'outside again\n');
  await (await c.resolveHold(a.id,'keep_mine')).published;
  assert.equal((await c.get(a.id,{include})).document,'outside again\n');
});

test('invalid definitions from another editor keep the last good catalog and report a read-only incident',async t=>{
  const f=fixture(t,{'_types/task.md':taskDoc});
  const h=await f.open({apply:true});
  const c=h.client;
  const a=await c.get(byPath);
  f.write('_types/task.md','---\nnot: a definition\n---\n');
  const reports=[];
  const off=c.onStatus(s=>reports.push(s));
  t.after(off);
  const blocked=await h.refresh();
  await until(()=>reports.some(s=>s.incidents[0]?.kind==='read_only'),'catalog incident');
  assert.equal(blocked.incidents[0].kind,'read_only');
  assert.equal(blocked.incidents[0].details.reason,'catalog_rejected');
  assert.equal((await c.describe()).types[0].name,'task');
  await assert.rejects(()=>c.update(a.id,{body:'no'}),{code:'collection_invalid',reason:'catalog_rejected'});
  assert.equal(f.read('a.md'),source);
  f.write('_types/task.md',taskDoc);
  assert.deepEqual((await h.refresh()).incidents,[]);
  await until(()=>reports.at(-1)?.incidents.length===0,'catalog recovery');
  await (await c.update(a.id,{body:'repaired'})).published;
  assert.ok(f.read('a.md').endsWith('repaired'));
});

test('the same contract queries, field mapping and nested writes work across a real folder and a replica',async t=>{
  const {bookFiles,exerciseBook}=await import('./contract-example.mjs');
  const f=fixture(t,bookFiles);
  const h=await f.open({apply:true});
  await exerciseBook(h.client);
  await h.close();
  const {client}=await f.open();
  const contract={id:'demo.reading',version:'1.0.0'};
  const saved=await client.getContract({path:'Cards/The Waves.md'},contract);
  assert.deepEqual(saved.fields,{title:'Edited',finished:false});
  const added=await client.getContract({path:'Cards/B.md'},contract);
  assert.equal(added.fields.finished,true);
  assert.match(f.read('Cards/The Waves.md'),/edition: 1931/);
});
