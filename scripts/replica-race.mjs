// Real processes. Each writer has its own database, a connection to one
// shared ordered log and a second connection to one shared offline queue.
import {fork,spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {loadEngine} from '../lib/node.mjs';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';

const count=4,rounds=6,collection='race';
const initial={files:{'Log.md':'---\nlabels: []\n---\n'},ids:{log:'Log.md'}};
const options={collection,initial};
const shared={...options,device:'shared'};
const makeClient=(engine,dir,n)=>new StoredReplica(engine,join(dir,'peer-'+n+'.db'),{...options,device:'writer-'+n});
const makeLog=(engine,dir)=>new StoredReplicaLog(engine,join(dir,'order.db'),options);
const makeShared=(engine,dir)=>new StoredReplica(engine,join(dir,'shared.db'),shared);
const edit=key=>({op:'update',id:'log',add:{labels:[key]}});
const create=n=>({op:'create',id:'claim-'+n,path:'Owner.md',body:'writer '+n+'\n'});

// A fresh Blood process per operation intentionally throws the cache
// away. Keep the other two writers on long-lived Node/WASM handles.
class Standalone {
  constructor(file,input) {
    this.file=file;
    this.run('init',input);
  }
  run(name,input={}) {
    const result=spawnSync(process.env.MDBASE_PEER_BINARY||'build/mdbase-local',
      ['peer',name,this.file,'-','--apply'],{encoding:'utf8',input:JSON.stringify(input),timeout:30000});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr+result.stdout);
    return JSON.parse(result.stdout);
  }
  submit(id,op){return this.run('submit',{id,mutation:{ops:[op]}}).receipt;}
  offer(options){return this.run('offer',options);}
  append(packet){return this.run('append',{packet});}
  sync(log,options){return this.run('sync',{log:log.file,...options});}
  get pending(){return this.run('status').pending;}
  get head(){return this.run('status').head;}
  receipt(id){return this.run('receipt',{id}).receipt;}
  close(){}
}

async function run(dir,n){
  const standalone=process.argv.includes('--standalone') && n>=2;
  const engine=standalone?null:await loadEngine(n%2?'native':'wasm');
  const client=standalone?new Standalone(join(dir,'peer-'+n+'.db'),{...options,device:'writer-'+n}):makeClient(engine,dir,n);
  const server=standalone?new Standalone(join(dir,'order.db'),options):makeLog(engine,dir);
  const queue=standalone?new Standalone(join(dir,'shared.db'),shared):makeShared(engine,dir);
  async function barrier(message){
    const wait=once(process,'message');
    process.send(message);
    await wait;
  }
  try {
    client.submit('create-'+n,create(n));
    for(let i=0;i<rounds;i++){
      const key='item-'+n+'-'+i;
      client.submit(key,edit(key));
    }
    // Freeze the same observed head in all proposals.
    const {packet}=client.offer({limit:1});
    await barrier('prepared');
    const result=server.append(packet);
    queue.submit('common',edit('common'));
    for(let i=0;i<rounds;i++){
      const key='item-'+n+'-'+i;
      queue.submit(key,edit(key));
    }
    const report=await client.sync(server,{limit:2});
    assert.equal(client.pending,0);
    await barrier('pushed');
    await client.sync(server,{limit:3});
    assert.equal(client.head.seq,count*rounds+1);
    return {first:result.status==='applied',raced:report.raced,seq:client.head.seq,
      hash:client.head.hash,decision:client.receipt('create-'+n).state};
  } finally {client.close();server.close();queue.close();}
}

async function race(){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','peer-race-'));
  const children=[],exits=[];
  const waiting=new Map();
  try{
    const jobs=Array.from({length:count},(_,i)=>new Promise((resolve,reject)=>{
      const child=fork(new URL(import.meta.url),[dir,String(i),...process.argv.slice(2)],{execArgv:['--no-warnings'],timeout:180000});
      children.push(child);
      exits.push(once(child,'exit').catch(()=>{}));
      let report;
      child.on('message',value=>{
        if(typeof value!=='string'){report=value;return;}
        const done=(waiting.get(value)??0)+1;
        waiting.set(value,done);
        if(done===count)for(const process of children)process.send('go');
      });
      child.once('error',reject);
      child.once('exit',(code,signal)=>code===0&&report?resolve(report):reject(Error('Writer '+i+' exited '+(signal??code))));
    }));
    const answers=await Promise.all(jobs);
    assert.equal(answers.filter(x=>x.first).length,1);
    const winner=answers.findIndex(x=>x.first);
    for(const [i,answer] of answers.entries()){
      assert.equal(answer.decision,i===winner?'confirmed':'rejected');
      assert.equal(answer.hash,answers[0].hash);
    }
    const keys=Array.from({length:count},(_,n)=>Array.from({length:rounds},(_,i)=>'item-'+n+'-'+i)).flat().sort();
    for(const backend of ['native','wasm']){
      const engine=await loadEngine(backend);
      const server=makeLog(engine,dir),queue=makeShared(engine,dir);
      try {
        assert.equal(server.head.seq,keys.length+1);
        assert.equal(server.head.hash,answers[0].hash);
        assert.equal(server.view().visible.files['Owner.md'],'writer '+winner+'\n');
        assert.deepEqual(server.asCollection().read('Log.md').frontmatter.labels.sort(),keys);
        assert.equal(queue.generation,keys.length+1);
        assert.equal(queue.pending,keys.length+1);
        assert.deepEqual(queue.asCollection().read('Log.md').frontmatter.labels.sort(),['common',...keys].sort());
        for(let i=0;i<count;i++){
          const client=makeClient(engine,dir,i);
          try{
            assert.deepEqual(client.head,server.head);
            assert.equal(client.pending,0);
            assert.deepEqual(client.view().confirmed,server.view().confirmed);
          }finally{client.close();}
        }
      }finally{server.close();queue.close();}
    }
    console.log({writers:count,standalone:process.argv.includes('--standalone')?2:0,commits:keys.length+1,claimWinner:winner,claimRejections:count-1,
      replans:answers.reduce((n,x)=>n+x.raced,0),offlineQueue:keys.length+1,reopened:2*(count+2)});
  }finally{
    for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await Promise.all(exits);
    rmSync(dir,{recursive:true,force:true});
  }
}
if(process.send)process.send(await run(process.argv[2],Number(process.argv[3])));
else await race();
