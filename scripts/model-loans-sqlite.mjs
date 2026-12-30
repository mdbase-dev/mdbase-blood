// Exercise every concrete edge through two independent hosts. Import
// verified snapshots, work on a private pair of databases and always
// reopen after the change. No concurrent writer or backup runs on a copy.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {loadEngine} from 'mdbase-blood/node';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';
import {fixture,walk} from './model-loans.mjs';

const {local,steps,apply,transition,restore,snapshots}=fixture;
const engine=await loadEngine('wasm');
const exe=process.env.MDBASE_PEER_BINARY??'build/mdbase-local';
function run(name,file,value,mutate=false){
  const args=['peer',name,file];
  if(value!==undefined)args.push('-');
  if(mutate)args.push('--apply');
  const result=spawnSync(exe,args,{encoding:'utf8',timeout:15000,input:JSON.stringify(value)});
  assert.ifError(result.error);
  assert.equal(result.status,0,[name,result.stderr,result.stdout].join(' ').slice(0,400));
  return JSON.parse(result.stdout);
}
function command([device,log]){
  return {
    device:{
      get head(){return run('status',device).head;},
      submit:(id,ops)=>run('submit',device,{id,mutation:{ops}},true).receipt,
      offer:options=>run('offer',device,options,true),
      receive:packet=>run('receive',device,{packet},true),
      serialize:()=>JSON.stringify(run('export',device))
    },
    log:{
      append:packet=>run('append',log,{packet},true),
      read:(after,options)=>run('read',log,{after,...options}),
      serialize:()=>JSON.stringify(run('export',log))
    }
  };
}
function stored([dev,path],fn){
  const device=StoredReplica.open(engine,dev,local);
  try{
    const log=StoredReplicaLog.open(engine,path);
    try{return fn({device,log});}
    finally{log.close();}
  }finally{device.close();}
}
function copies(root,files){
  return files.map((file,i)=>{
    // Neither host has an open handle. Pending WAL data must never be lost.
    assert.ok(!existsSync(file+'-wal'));
    const copy=join(root,'work-'+i+'.db');
    copyFileSync(file,copy);
    return copy;
  });
}
function match(pair,state){
  assert.deepEqual(snapshots(pair).map(s=>JSON.parse(s)),state);
}
const counts={states:0,edges:0,sqliteWrites:0};
const {queue}=await walk(engine);
const base=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','model-loan-'));
try{
  for(const {archives,model,trace} of queue){
    const dir=mkdtempSync(join(base,'pair-'));
    const files=archives.map((archive,i)=>{
      const path=join(dir,'origin-'+i+'.db');
      run('import',path,JSON.parse(archive),true);
      return path;
    });
    const before=stored(files,p=>[p.device.generation,p.log.generation]);
    counts.states++;
    for(const op of steps){
      try{
        const {reply}=transition(model,op);
        const p=restore(engine,archives);
        assert.deepEqual(apply(p,op),reply);
        const after=snapshots(p);
        const state=after.map(s=>JSON.parse(s));
        const generation=before.map((n,i)=>n+Number(after[i]!==archives[i]));
        for(const cli of [true,false]){
          const work=mkdtempSync(join(dir,'edge-'));
          const paths=copies(work,files);
          const delivered=cli?apply(command(paths),op):stored(paths,db=>apply(db,op));
          assert.deepEqual(delivered,reply);
          stored(paths,db=>{
            assert.deepEqual([db.device.generation,db.log.generation],generation);
            if(cli)match(db,state);
          });
          if(!cli)match(command(paths),state);
          counts.sqliteWrites+=generation[0]-before[0]+generation[1]-before[1];
          rmSync(work,{recursive:true,force:true});
          counts.edges++;
        }
      }catch(e){console.error('Trace',trace,op);throw e;}
    }
    rmSync(dir,{recursive:true,force:true});
  }
}finally{rmSync(base,{recursive:true,force:true});}
assert.deepEqual(counts,{states:249,edges:3486,sqliteWrites:776});
console.log('Scanner reopened after every SQLite transition',counts);
