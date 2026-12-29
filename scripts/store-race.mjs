// Four independent Node processes, two per Blood target, contend for the
// same file, identical retry keys, guarded writes and unguarded list edits.
import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {openHistoryStore} from '../lib/store.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const clients=4,rounds=16;
const initial={files:{'Log.md':'---\nlabels: []\n---\n'},ids:{log:'Log.md'}};
const options=i=>({initial,backend:i%2?'native':'wasm',executable,wasm:readFileSync(executable+'.wasm')});
const rejected=error=>error.cause?.error?.code==='concurrent_modification';
const change=patch=>({op:'update',id:'log',patch});

async function run(path,i){
  const store=await openHistoryStore(path,options(i));
  const outcome={winner:false,first:false,checkpoints:0};
  try{
    process.send('ready');
    await once(process,'message');
    const boot=await store.submit(change({active:true}),{key:'same',ifVersion:0});
    outcome.first=!boot.replayed;
    try{
      await store.submit(change({owner:i}),{key:'owner-'+i,ifVersion:1});
      outcome.winner=true;
    }catch(error){if(!rejected(error))throw error;}
    for(let n=0;n<rounds;n++){
      const key='tag-'+i+'-'+n;
      const update={op:'update',id:'log',add:{labels:[key]}};
      const accepted=await store.submit(update,{key});
      assert.equal(accepted.replayed,false);
      const repeated=await store.submit(update,{key,ifVersion:0});
      assert.equal(repeated.replayed,true);
      assert.equal(repeated.version,accepted.version);
      if(n%5===4){
        try{await store.saveCheckpoint();outcome.checkpoints++;}
        catch(error){if(!rejected(error))throw error;}
      }
    }
    return outcome;
  }finally{await store.close();}
}
async function race(){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','store-race-'));
  const path=join(dir,'log.sqlite');
  const running=[];
  let waiting=0;
  try{
    const jobs=Array.from({length:clients},(_,i)=>new Promise((resolve,reject)=>{
      const child=fork(new URL(import.meta.url),[path,String(i)],{execArgv:['--no-warnings'],timeout:120000});
      running.push(child);
      let report;
      child.on('message',message=>{
        if(message!=='ready')report=message;
        else if(++waiting===clients)for(const other of running)other.send('start');
      });
      child.on('error',reject);
      child.on('exit',(code,signal)=>code===0 && report?resolve(report):reject(Error('Client '+i+' exited '+(signal??code))));
    }));
    const results=await Promise.all(jobs);
    assert.equal(results.filter(x=>x.first).length,1);
    const owners=results.flatMap((x,i)=>x.winner?[i]:[]);
    assert.equal(owners.length,1);
    const expected=Array.from({length:clients},(_,i)=>Array.from({length:rounds},(_,n)=>'tag-'+i+'-'+n)).flat().sort();
    const target=2+clients*rounds;
    for(const i of [0,1]){
      const h=await openHistoryStore(path,options(i));
      try{
        const row=await h.read('Log.md');
        assert.equal(row.frontmatter.owner,owners[0]);
        assert.deepEqual(row.frontmatter.labels.toSorted(),expected);
        const audit=await h.verify();
        assert.equal(audit.commits,target);
        assert.equal(audit.version,target);
        assert.equal((await h.changes()).length,target);
      }finally{await h.close();}
    }
    console.log('Concurrent SQLite history',{clients,versions:target,keys:expected.length,checkpoints:results.reduce((sum,x)=>sum+x.checkpoints,0)});
  }finally{
    for(const child of running)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    rmSync(dir,{recursive:true,force:true});
  }
}
if(process.send)process.send(await run(process.argv[2],Number(process.argv[3])));
else await race();
