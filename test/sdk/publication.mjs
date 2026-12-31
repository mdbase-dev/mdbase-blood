// The opt-in SQLite publication of one existing record. The released SDK
// encodes every request, and real folder hosts read back every result.
//
// The file journal (manifest v4) can only prepare this commit. Replacing
// local_publication.token decides it, in the same SQLite transaction as the
// accepted bytes, file identity, revision, clock and SDK receipt. Nothing here
// may pass through the older `pending` row and `committed` marker instead.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {chmodSync,existsSync,lstatSync,readFileSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture,hello,request} from './stdio-fixture.mjs';
import {LocalFolder} from '../../lib/local-folder.mjs';
import {loadEngine,recoverDirectory} from '../../lib/node.mjs';

// A missing or outdated probe is a failure. Skipping would look like a pass.
const probe=process.env.MDBASE_DATA_PROBE&&resolve(process.env.MDBASE_DATA_PROBE);
assert.ok(probe,'Set MDBASE_DATA_PROBE to build/data-probe');
const optIn=['--commit-mode','sqlite'];
const publisher={binary:probe,apply:true,commitMode:'sqlite'};
const before=['published','backup-0','install-0','before-identity','during-identity','before-commit'];
const after=['identity','release-new','retired'];
const recoveries=['stdio','wasm'];
const journals=['delete','wal'];

const test=(name,fn)=>nodeTest(name,{timeout:180000},fn);
const include={document:true};
const schema=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');
const body='Body stays put. 🐚\n';
const task=title=>'---\ntype: task\ntitle: '+title+'\nstatus: open\n---\n'+body;
const missing={code:'not_found'};
const sha=data=>createHash('sha256').update(data).digest('hex');
const journalDir=f=>join(f.folder,'.mdbase-blood-txn');

function fixture(t){
  const f=folderFixture(t,{
    'mdbase.yaml':'spec_version: "0.3.0"\nname: Publication\n',
    '_types/task.md':schema,'a.md':task('One'),'b.md':task('Other'),
  });
  chmodSync(join(f.folder,'a.md'),0o640);
  return f;
}
const edit=(record,title)=>({mutationId:sdk.uuidv7(),ops:[
  {kind:'update',id:record.id,ifRevision:record.revision,patch:new Map([['title',title]])},
]});
const submit=(client,{ops,mutationId},options={})=>client.submit(ops,{...options,mutationId});
async function publish(client,params){
  const receipt=await (await submit(client,params,{include})).published;
  assert.equal(receipt.state,'confirmed');
  assert.equal(receipt.published,'published');
  return receipt;
}
const compact=({mutationId})=>({state:'confirmed',mutation:mutationId,status:'applied',published:'published'});
const get=client=>client.get({path:'a.md'},{include});

// Send one submit from a new opted-in process, optionally stopping it.
function send(f,params,point){
  const env={...process.env,MDBASE_TEST_KILL_AFTER:point??''};
  const input=Buffer.concat([hello([{major:1,minor:3}]),request(3,'submit',sdk.wire.submitParams.enc(params))]);
  return spawnSync(probe,[...f.args,'--apply',...optIn],{input,timeout:30000,env});
}
function kill(f,params,point){
  const child=send(f,params,point);
  assert.equal(child.signal,'SIGKILL',point+' (exit '+child.status+') '+child.stderr);
}

function reply(child){
  const frames=new sdk.RecordReader().push(child.stdout).map(b=>sdk.wire.clientFrame.dec(sdk.decode(b)));
  assert.ok(frames.find(frame=>frame.id===0)?.result,'the folder did not open: '+child.stderr);
  const answer=frames.find(frame=>frame.id===3);
  assert.ok(answer,'no reply to submit: '+child.stderr);
  return answer;
}

function database(f,run,options={readOnly:true}){
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),options);
  try{return run(db)}finally{db.close()}
}
// Every durable value that this commit may, or must not, change.
function saved(f){
  return database(f,db=>{
    const read=(table,order)=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
      ?db.prepare('SELECT * FROM '+table+' ORDER BY '+order).all().map(row=>({...row})):[];
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const publications=read('local_publication','1');
    assert.ok(publications.length<2);
    const clocks=read('client_clock','slot');
    return {
      token:publications[0]?.token??null,
      clock:clocks[0]?.captured??null,
      records:read('records','path'),
      accepted:read('accepted','path').map(row=>({...row,content:Buffer.from(row.content).toString()})),
      receipts:read('client_receipts','mutation'),
      aliases:read('aliases','name'),
      holds:read('file_holds','id'),
      pending:read('pending','id'),
    };
  });
}
const mode=f=>database(f,db=>db.prepare('PRAGMA journal_mode').get().journal_mode);
// Recovery may replace the token to fence off an old writer.
const content=({token,...state})=>state;

// Derive the single acceptable next state from the prior one, the bytes on
// disk and the inode holding them. All other rows must be untouched.
function assertCommitted(f,prior,next,params,title){
  const id=params.ops[0].id;
  const text=f.read('a.md');
  assert.ok(text.includes('\ntitle: '+title+'\n'),text);
  assert.ok(text.endsWith(body));
  const stat=lstatSync(join(f.folder,'a.md'),{bigint:true});
  assert.equal(Number(stat.mode&0o777n),0o640);
  assert.ok(next.token,'missing publication token');
  assert.notEqual(next.token,prior.token);
  assert.ok(Number.isSafeInteger(next.clock)&&next.clock>(prior.clock??0));
  const modified=/^modified: (.+)$/m.exec(text)?.[1].replace(/^(["'])(.*)\1$/,'$2');
  assert.equal(Date.parse(modified),next.clock,'the lifecycle date is the durable clock');
  const receipt=next.receipts.find(row=>row.mutation===params.mutationId);
  assert.match(receipt?.digest??'',/^[0-9a-f]{64}$/);
  const replace=(rows,row)=>rows.map(old=>old.path==='a.md'?row:old);
  assert.deepEqual(content(next),{
    ...content(prior),
    clock:next.clock,
    records:replace(prior.records,{id,path:'a.md',revision:sdk.revisionOf(text),
      file_id:[stat.dev,stat.ino,stat.birthtimeNs].join(':')}),
    accepted:replace(prior.accepted,{path:'a.md',digest:sha(text),
      modified:Number(stat.mtimeNs/1000000n),content:text}),
    receipts:[...prior.receipts,{mutation:params.mutationId,digest:receipt.digest,outcome:'applied'}]
      .sort((a,b)=>a.mutation<b.mutation?-1:1),
    pending:[],
  });
}

// Check the protocol itself at the moment of death, before any recovery.
function assertJournal(f,point){
  let dir=journalDir(f);
  if(point==='retired'){
    assert.equal(existsSync(dir),false);
    const retired=readdirSync(f.folder).filter(name=>name.startsWith('.mdbase-blood-retired-'));
    assert.equal(retired.length,1);
    dir=join(f.folder,retired[0]);
  }
  assert.equal(existsSync(join(dir,'committed')),false,point+' has a commit marker');
  const manifest=JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8'));
  assert.equal(manifest.version,4,point);
  assert.match(manifest.previous,/^[0-9a-f]{64}$/,point);
  assert.deepEqual(manifest.entries.map(entry=>entry.name),['a.md'],point);
}
function assertSettled(f){
  assert.equal(existsSync(journalDir(f)),false);
  assert.equal(lstatSync(join(f.folder,'a.md')).nlink,1);
  assert.equal(lstatSync(join(f.folder,'a.md')).mode&0o777,0o640);
  assert.deepEqual(saved(f).pending,[]);
}

// Leave receipts for the crash to preserve. `prime` also makes a previous
// SQLite publication, so the next one replaces an existing token.
async function prepare(t,stateJournal,prime=true){
  const f=fixture(t);
  const history=[];
  const legacy=await f.open({apply:true,stateJournal});
  const other=await legacy.client.get({path:'b.md'});
  history.push(edit(other,'Another'));
  await publish(legacy.client,history[0]);
  await legacy.close();
  if(prime){
    const host=await f.open(publisher);
    history.push(edit(await get(host.client),'Two'));
    await publish(host.client,history[1]);
    await host.close();
  }
  const reader=await f.open();
  const record=await get(reader.client);
  await reader.close();
  const prior=saved(f);
  assert.equal(mode(f),stateJournal);
  assert.equal(prior.receipts.length,history.length);
  assert.equal(prior.token!==null||!prime,true,'the first publication left no token');
  return {f,history,record,prior};
}

const attempt=(f,recovery)=>recovery==='wasm'?LocalFolder.open(f.folder,null,{backend:'wasm'}):f.open({apply:true});
async function recover(f,recovery){
  const host=await attempt(f,recovery);
  await host.close();
}

for(const stateJournal of journals)for(const recovery of recoveries){
  test('a killed publication is wholly old or new after '+recovery+' recovery with '+stateJournal+' state',async t=>{
    const cases=[...before,...after].map(point=>({point,prime:true}));
    // The first opted-in write on a folder has no earlier token to replace.
    for(const point of ['published','during-identity','identity'])cases.push({point,prime:false});
    for(const {point,prime} of cases)await t.test(point+(prime?'':' on first use'),async t=>{
      const {f,history,record,prior}=await prepare(t,stateJournal,prime);
      const inode=lstatSync(join(f.folder,'a.md')).ino;
      const params=edit(record,'Edited');
      kill(f,params,point);

      const decided=after.includes(point);
      const stopped=saved(f);
      assertJournal(f,point);
      if(decided)assertCommitted(f,prior,stopped,params,'Edited');
      else{
        assert.deepEqual(content(stopped),content(prior));
        if(prime)assert.equal(stopped.token,prior.token);
      }

      // Neither host is told about the commit mode.
      await recover(f,recovery);
      assertSettled(f);
      assert.equal(mode(f),stateJournal);
      if(decided)assertCommitted(f,prior,saved(f),params,'Edited');
      else{
        assert.deepEqual(content(saved(f)),content(prior));
        assert.equal(f.read('a.md'),record.document);
        assert.equal(lstatSync(join(f.folder,'a.md')).ino,inode);
      }

      // Retry the original SDK request through both kinds of writer.
      const retrying=await f.open(recovery==='wasm'?publisher:{apply:true});
      const c=retrying.client;
      for(const old of history)assert.deepEqual(await c.receipt(old.mutationId),compact(old));
      if(decided)assert.deepEqual(await c.receipt(params.mutationId),compact(params));
      else await assert.rejects(c.receipt(params.mutationId),missing);
      const found=await get(c);
      assert.equal(found.id,record.id);
      assert.equal(found.document,f.read('a.md'));
      assert.equal(found.revision,sdk.revisionOf(found.document));
      const atRetry=saved(f);
      const retried=await (await submit(c,params)).published;
      if(decided){
        assert.deepEqual(retried,compact(params));
        assert.deepEqual(saved(f),atRetry,'a settled retry wrote something');
      }else assert.equal(retried.status,'applied');
      const edited=await get(c);
      assert.equal(edited.id,record.id);
      assert.equal(edited.frontmatter.title,'Edited');
      assert.equal(edited.document,f.read('a.md'));

      // The old key must stay harmless once a different edit is on top.
      const later=edit(edited,'Later');
      const receipt=await publish(c,later);
      const latest=f.read('a.md');
      assert.equal(receipt.records[0].document,latest);
      await submit(c,params);
      assert.equal(f.read('a.md'),latest);
      await assert.rejects(submit(c,{...later,mutationId:params.mutationId}),{code:'conflict',reason:'mutation_reused'});
      await retrying.close();
      assertSettled(f);

      const final=saved(f);
      const fresh=await f.open({apply:true});
      for(const old of [...history,params,later]){
        assert.deepEqual(await fresh.client.receipt(old.mutationId),compact(old));
        assert.deepEqual((await submit(fresh.client,old)).receipt,compact(old));
      }
      const reread=await get(fresh.client);
      assert.deepEqual([reread.id,reread.document,reread.revision],[record.id,latest,sdk.revisionOf(latest)]);
      await fresh.close();
      await recover(f,'wasm');
      assert.equal(f.read('a.md'),latest);
      assert.deepEqual(content(saved(f)),content(final));
    });
  });
}

for(const stateJournal of journals){
  test('consecutive SDK updates replace the token without a pending row using '+stateJournal+' state',async t=>{
    const {f,history,record,prior}=await prepare(t,stateJournal,false);
    const host=await f.open(publisher);
    let state=prior,current=record;
    for(const title of ['Second','Third','Fourth']){
      const params=edit(current,title);
      const receipt=await publish(host.client,params);
      assert.equal(receipt.records[0].id,record.id);
      assert.equal(receipt.records[0].document,f.read('a.md'));
      const next=saved(f);
      assertCommitted(f,state,next,params,title);
      assertSettled(f);
      assert.deepEqual(await host.client.receipt(params.mutationId),receipt);
      assert.deepEqual((await submit(host.client,params)).receipt,receipt);
      assert.deepEqual(saved(f),next);
      history.push(params);
      state=next;
      current=await get(host.client);
    }
    await host.close();
    const next=await f.open();
    assert.deepEqual(await get(next.client),current);
    for(const params of history)assert.deepEqual(await next.client.receipt(params.mutationId),compact(params));
  });

  test('a publication never reaches the older pending row or commit marker using '+stateJournal+' state',async t=>{
    // The probe dies at these steps of the older protocol if it takes them.
    for(const point of ['before-prepare','prepared','committed']){
      const {f,record,prior}=await prepare(t,stateJournal);
      const params=edit(record,'Edited');
      const child=send(f,params,point);
      assert.equal(child.signal,null,'used the older step '+point);
      assert.equal(child.status,0,String(child.stderr));
      assert.equal(sdk.wire.submitResult.dec(reply(child).result)[0].state,'confirmed');
      assertCommitted(f,prior,saved(f),params,'Edited');
      assertSettled(f);
    }
  });
}

// The store refuses unknown schema objects, so a trigger cannot inject this
// failure. In rollback mode a reader lets the transaction start and blocks its
// COMMIT, after every row has been written.
test('a failed SQLite commit restores the file and leaves the same mutation usable',async t=>{
  const {f,record,prior}=await prepare(t,'delete');
  const params=edit(record,'Edited');
  const writer=await f.open(publisher);
  const lock=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
  try{
    lock.exec('BEGIN');
    lock.prepare('SELECT count(*) FROM records').get();
    const error=await submit(writer.client,params).then(()=>undefined,error=>error);
    assert.ok(error,'reported success without a commit');
  }finally{lock.close()}
  // Refusing further work on this connection would also be safe.
  await writer.close().catch(()=>{});
  assert.deepEqual(saved(f),prior);
  // The writer can roll back itself or leave that to the next host.
  const host=await f.open({apply:true});
  assert.equal(f.read('a.md'),record.document);
  await assert.rejects(host.client.receipt(params.mutationId),missing);
  assert.deepEqual(content(saved(f)),content(prior));
  await publish(host.client,params);
  assert.ok(f.read('a.md').includes('title: Edited'));
  await host.close();
  assertSettled(f);
});

test('previews, stale revisions and outside edits never move the token',async t=>{
  const {f,record,prior}=await prepare(t,'delete');
  const host=await f.open(publisher);
  const c=host.client;
  const params=edit(record,'Edited');
  assert.equal((await submit(c,params,{dryRun:true})).receipt.state,'pending');
  await assert.rejects(c.receipt(params.mutationId),missing);
  assert.deepEqual(saved(f),prior);

  const stale=edit({...record,revision:'sha256:'+'f'.repeat(64)},'Stale');
  const refused=await submit(c,stale);
  assert.equal(refused.receipt.state,'rejected');
  await assert.rejects(refused.confirmed,{code:'conflict',reason:'revision'});
  assert.deepEqual(await c.receipt(stale.mutationId),refused.receipt);
  const rejected=saved(f);
  assert.deepEqual({...rejected,receipts:prior.receipts},prior);
  assert.equal(f.read('a.md'),record.document);

  const outside=task('Outside');
  f.write('a.md',outside);
  await assert.rejects(submit(c,params),{code:'conflict',reason:'concurrent_modification'});
  await assert.rejects(c.receipt(params.mutationId),missing);
  assert.equal(f.read('a.md'),outside);
  const refreshed=saved(f);
  assert.equal(refreshed.token,prior.token);
  assert.equal(refreshed.clock,prior.clock);
  assert.deepEqual(refreshed.receipts,rejected.receipts);
  assert.deepEqual(refreshed.pending,[]);
  assert.equal(existsSync(journalDir(f)),false);
  const current=await get(c);
  assert.equal(current.id,record.id);
  assert.equal(current.document,outside);
  await publish(c,edit(current,'After outside'));
  await host.close();
  assertSettled(f);
});

for(const recovery of recoveries)test(recovery+' recovery refuses a token that is neither side of the journal',async t=>{
  for(const point of ['install-0','identity']){
    const {f,record,prior}=await prepare(t,'delete');
    const params=edit(record,'Edited');
    kill(f,params,point);
    const {token}=saved(f);
    const text=f.read('a.md');
    const manifest=readFileSync(join(journalDir(f),'manifest.json'),'utf8');
    // Keep the length and alphabet of the real token.
    const unrelated=token.slice(0,-1)+(token.endsWith('0')?'1':'0');
    const put=value=>database(f,db=>assert.equal(db.prepare('UPDATE local_publication SET token=?').run(value).changes,1),{});
    put(unrelated);
    await assert.rejects(async()=>{
      const host=await attempt(f,recovery);
      await host.close();
    },undefined,point);
    assert.equal(saved(f).token,unrelated,point);
    assert.equal(f.read('a.md'),text,point);
    assert.equal(readFileSync(join(journalDir(f),'manifest.json'),'utf8'),manifest,point);
    put(token);
    await recover(f,recovery);
    assertSettled(f);
    if(point==='identity')assertCommitted(f,prior,saved(f),params,'Edited');
    else{
      assert.equal(f.read('a.md'),record.document);
      assert.deepEqual(content(saved(f)),content(prior));
    }
  }
});

// `recover` is given a folder, not its identity database. It may refuse a v4
// journal or consult SQLite, but a missing marker is not proof of a rollback.
test('journal-only recovery cannot contradict the SQLite decision',async t=>{
  const engine=await loadEngine('wasm');
  const cli=resolve(import.meta.dirname,'../../build/mdbase');
  const tools={
    node:f=>{try{recoverDirectory(engine,f.folder,{apply:true})}catch{}},
    native:f=>assert.ifError(spawnSync(cli,['-C',f.folder,'recover','--apply'],{timeout:30000}).error),
  };
  for(const [name,run] of Object.entries(tools))for(const point of ['before-identity','identity']){
    const {f,record,prior}=await prepare(t,'delete');
    const params=edit(record,'Edited');
    kill(f,params,point);
    run(f);
    await recover(f,'stdio');
    assertSettled(f);
    if(point==='identity')assertCommitted(f,prior,saved(f),params,'Edited');
    else{
      assert.equal(f.read('a.md'),record.document,name);
      assert.deepEqual(content(saved(f)),content(prior),name);
    }
  }
});

test('the commit mode needs a writer and a known name',async t=>{
  const f=fixture(t);
  await assert.rejects(f.open({commitMode:'sqlite'}),{code:'invalid_input'});
  await assert.rejects(f.open({apply:true,commitMode:'other'}),{code:'invalid_input'});
  const refuse=(args,problem)=>{
    const child=spawnSync(binary,[...f.args,...args],{input:'',encoding:'utf8',timeout:10000});
    assert.notEqual(child.status,0);
    assert.match(child.stderr,/commit-mode/);
    // An older binary mentions the option too, but only as unexpected.
    assert.doesNotMatch(child.stderr,/Unexpected option/,problem);
  };
  refuse(optIn,'viewer');
  refuse(['--apply','--commit-mode','other'],'unknown mode');
  assert.equal(f.read('a.md'),task('One'));
});
