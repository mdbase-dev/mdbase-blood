// Independent processes contend for the same hosted collection. Keep the
// winner open until all losers have tried again with takeOver. Inside the
// winner, every save is based on the same revision. No timer orders calls.
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {Collection} from 'mdbase-blood/local';

const path='Log.md',width=8;
const module=new URL(import.meta.url);
const targets=['native','wasm'];
if (process.argv.includes('--standalone')) targets.push('standalone');
if (process.argv.includes('--addon')) targets.push('addon');

async function opener(backend,root) {
  if(backend==='rust'||backend==='addon') {
    process.env.MDBASE_NATIVE=resolve(backend==='rust'?'.reference/node/rust.node':'build/mdbase-blood.node');
    const {Collection:Client}=await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js');
    return takeOver=>Client.open(root,{takeOver});
  }
  return takeOver=>Collection.open(root,{backend,takeOver});
}
const file=(root,name=path)=>readFileSync(join(root,name),'utf8');

async function contender(root,backend) {
  const [start]=await once(process,'message');
  let db;
  const open=await opener(backend,root);
  const wait=async value=>{
    const next=once(process,'message');
    process.send(value);
    return (await next)[0];
  };
  await wait('ready');
  try {
    try { db=await open(start.takeOver); }
    catch(error) {
      if(error.code!=='already_hosted')throw error;
      assert.equal(await wait('busy'),'retry');
      await assert.rejects(open(true),{code:'already_hosted'});
      process.send('still busy');
      return;
    }
    const row=await db.get(path);
    assert.equal(row.body,start.body);
    assert.equal(await wait({id:row.id,revision:row.revision}),'won');
    // Rust participates in lock checks only. Its database and ID mapping
    // are private to the reference implementation.
    if(backend==='rust')return;
    const header=await db.changes();
    const expect='round '+start.round+' from '+backend;
    const attempts=Array.from({length:width},(_,i)=>db.update(row,{
      body:expect+' save '+i+'\n',ifRevision:row.revision,
    }));
    const results=await Promise.allSettled(attempts);
    const commits=results.filter(r=>r.status==='fulfilled');
    assert.equal(commits.length,1);
    for(const result of results)if(result.status==='rejected')assert.equal(result.reason.code,'conflict');
    const current=commits[0].value;
    assert.equal(current.id,row.id);
    assert.equal(current.body,expect+' save 0\n');
    assert.notEqual(current.revision,row.revision);
    assert.equal((await db.get(row)).body,current.body);
    assert.equal(await db.document(row),current.body);
    assert.deepEqual((await db.changes(header.cursor)).changes,[{id:row.id,path,kind:'put'}]);
    assert.deepEqual(await db.holds(),[]);
    await wait({revision:current.revision,body:current.body});
  } finally {
    await db?.close();
    process.disconnect();
  }
}

function launch(root,backend) {
  const cp=fork(module,[root,backend],{execArgv:['--no-warnings'],timeout:90000});
  let ended;
  const exit=new Promise(resolve=>{
    cp.once('exit',(code,signal)=>{ ended={code,signal};resolve(ended); });
  });
  return {
    backend,exit,
    stop(){if(!ended)cp.kill('SIGKILL');},
    send(value){cp.send(value);},
    async request(value) {
      assert.ok(!ended,backend+' already exited');
      const response=once(cp,'message');
      cp.send(value);
      const output=await Promise.race([response,exit]);
      assert.ok(Array.isArray(output),backend+' exited while awaiting a reply '+JSON.stringify(output));
      return output[0];
    },
  };
}

async function exercise() {
  const root=resolve(mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','folder-race-')));
  let id,revision,body='initial\n',deaths=0,contests=0,blocked=0;
  const rounds=12,wins=Object.fromEntries(targets.map(name=>[name,0]));
  try {
    writeFileSync(join(root,'mdbase.yaml'),'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n');
    writeFileSync(join(root,path),body);
    for(let i=0;i<130;i++)writeFileSync(join(root,'test-'+i+'.md'),'source '+i+'\n');
    const reference=process.argv.includes('--reference');
    // Include both acquisition orders against the real local host. The
    // other rounds start all Blood targets at the same barrier.
    for(let round=0;round<rounds+(reference?1:0);round++){
      const clients=(reference?[...targets,'rust']:targets).map(b=>launch(root,b));
      const expected=round===rounds?'rust':round%3===0?targets[(round/3)%targets.length]:undefined;
      try {
        for(const value of await Promise.all(clients.map(c=>c.request({round,body,takeOver:round%2===1}))))
          assert.equal(value,'ready');
        const chosen=clients.find(c=>c.backend===expected);
        const replies=new Map();
        if(chosen)replies.set(chosen,await chosen.request('open'));
        const racers=clients.filter(c=>!replies.has(c) && (chosen||c.backend!=='rust'));
        await Promise.all(racers.map(async c=>replies.set(c,await c.request('open'))));
        if(!chosen)contests++;
        for(const c of clients)if(!replies.has(c))replies.set(c,await c.request('open'));
        const winners=clients.filter(c=>replies.get(c)!=='busy');
        assert.equal(winners.length,1);
        const winner=winners[0];
        if(chosen)assert.equal(winner,chosen);
        for(const c of clients)if(c!==winner){
          assert.equal(await c.request('retry'),'still busy');
          blocked+=2;
        }
        if(winner.backend==='rust')winner.send('won');
        else {
          const row=replies.get(winner);
          id??=row.id;
          revision??=row.revision;
          assert.equal(row.id,id);
          assert.equal(row.revision,revision);
          const update=await winner.request('won');
          ({body,revision}=update);
          assert.equal(file(root),body);
          wins[winner.backend]++;
          if(round%3===0){deaths++;winner.stop();}
          else winner.send('release');
        }
        for(const c of clients) {
          const crash=c===winner && winner.backend!=='rust' && round%3===0;
          assert.deepEqual(await c.exit,crash?{signal:'SIGKILL',code:null}:{signal:null,code:0});
        }
        assert.ok(!existsSync(join(root,'.mdbase-blood-txn')));
      } finally {
        for(const c of clients)c.stop();
        await Promise.all(clients.map(c=>c.exit));
      }
    }
    for(const backend of targets){
      const db=await (await opener(backend,root))(false);
      try {
        const row=await db.get({id});
        assert.deepEqual([row.path,row.revision,row.body],[path,revision,body]);
        assert.equal((await db.get('test-129.md')).body,'source 129\n');
        assert.ok(wins[backend]>0);
      } finally {await db.close();}
    }
    console.log({rounds,contests,wins,deaths,blocked,accepted:rounds,stale:rounds*(width-1),reference});
  } finally {rmSync(root,{recursive:true,force:true});}
}
if(process.send)await contender(...process.argv.slice(2));
else await exercise();
