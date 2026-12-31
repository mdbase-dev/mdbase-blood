// Crash an actual SDK exchange at each durable boundary. Instrumentation is
// confined to the child and leaves all the production store code unchanged.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine} from '../../lib/node.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';
import {SQLiteFileStore,StoredReplica,StoredReplicaLog} from '../../lib/replica-store.mjs';

const path='assets/camp.jpg';
const data=Uint8Array.from({length:4097},(_,i)=>i%251),digest=sdk.revisionOf(data);
const boundaries=['source bytes','local intent','shared bytes','append','sender receipt','recipient receipt','local copy'];
async function start(engine,directory,{collection,alice,bob}){
  const options={collection,initial:{files:{'Log.md':'![Camp](assets/camp.jpg)\n'}}};
  const store=name=>new SQLiteFileStore(join(directory,name+'.sqlite'));
  const log=new StoredReplicaLog(engine,join(directory,'log.sqlite'),options);
  const sharedFiles=store('shared');
  async function connect(device){
    const peer=new StoredReplica(engine,join(directory,device+'.sqlite'),{...options,device});
    const files=store('objects-'+device);
    const host=await openSdkHost(sdk,engine,peer,{log,online:false,files,sharedFiles});
    const client=await host.client();
    return {peer,files,host,client,async close(){
      await client.close();await host.close();peer.close();files.close();
    }};
  }
  const a=await connect(alice),b=await connect(bob);
  return {a,b,log,sharedFiles,async close(){
    await b.close();await a.close();sharedFiles.close();log.close();
  }};
}

function instrument(point){
  const db=new DatabaseSync(':memory:');
  const statement=Object.getPrototypeOf(db.prepare('SELECT 1'));
  db.close();
  const exec=DatabaseSync.prototype.exec,run=statement.run;
  let dirty=false,index=0;
  function cut(kind){
    const name=boundaries[Math.floor(index/2)];
    assert.equal(kind,name,[index,kind,name].join('/'));
    if(index++===point)process.kill(process.pid,'SIGKILL');
  }
  const metadata=['local intent','append','sender receipt','recipient receipt'];
  const objects=['source bytes','shared bytes','local copy'];
  DatabaseSync.prototype.exec=function(sql){
    const name=dirty&&sql==='COMMIT'?metadata.shift():undefined;
    if(name)cut(name);
    const result=exec.call(this,sql);
    if(name){dirty=false;cut(name);}
    return result;
  };
  statement.run=function(...args){
    const sql=this.sourceSQL;
    const name=sql.startsWith('INSERT INTO mdb_file_bytes')?objects.shift():undefined;
    if(name)cut(name);
    const result=run.apply(this,args);
    if(sql.startsWith('UPDATE mdb_replica_state'))dirty=true;
    if(name)cut(name);
    return result;
  };
}

if(process.argv[2]==='cut'){
  const [, , ,backend,directory,ids,point]=process.argv;
  const input=JSON.parse(ids);
  const {a,b}=await start(await loadEngine(backend),directory,input);
  instrument(Number(point));
  await a.client.files.upload(path,data,{mutationId:input.mutationId});
  await a.host.sync();
  await b.host.sync();
  throw Error('missed interruption '+point);
}else for(const [backend,other] of [['native','wasm'],['wasm','native']]){
  test(backend+' attachment exchange recovers on '+other+' at all seven storage boundaries',{timeout:180000},async t=>{
    const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','attachments-'));
    const engine=await loadEngine(other);
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    for(let cut=0;cut<boundaries.length*2;cut++){
      const input={collection:sdk.uuidv7(),alice:sdk.uuidv7(),bob:sdk.uuidv7(),mutationId:sdk.uuidv7()};
      const directory=mkdtempSync(join(root,'exchange-'));
      const label=(cut%2?'after ':'before ')+boundaries[Math.floor(cut/2)];
      const result=spawnSync(process.execPath,['--no-warnings',fileURLToPath(import.meta.url),
        'cut',backend,directory,JSON.stringify(input),String(cut)],{timeout:60000,encoding:'utf8'});
      assert.equal(result.signal,'SIGKILL',label+' '+(result.stderr||result.error||result.status));
      const pair=await start(engine,directory,input);
      try{
        const {a,b,log,sharedFiles}=pair;
        assert.equal(a.files.has(digest),cut>=1,label);
        assert.equal(a.peer.pending,Number(cut>=3&&cut<9),label);
        assert.equal(sharedFiles.has(digest),cut>=5,label);
        assert.equal(log.head.seq,Number(cut>=7),label);
        assert.equal(a.peer.head.seq,Number(cut>=9),label);
        assert.equal(b.peer.head.seq,Number(cut>=11),label);
        assert.equal(b.files.has(digest),cut>=13,label);
        if(log.head.seq)assert.deepEqual(sharedFiles.get(digest),data,label);
        if(cut===11||cut===12)assert.equal((await b.client.files.get({path})).state,'remote');
        // Replay the *same* SDK request even if the mutation was committed.
        const upload=await a.client.files.upload(path,data,{mutationId:input.mutationId});
        await a.host.sync();
        await b.host.sync();
        assert.equal((await upload.confirmed).seq,1,label);
        assert.equal(log.head.seq,1,label);
        assert.deepEqual(a.peer.head,log.head,label);
        assert.deepEqual(b.peer.head,log.head,label);
        assert.deepEqual(await b.client.files.download(upload.fileId),data,label);
        assert.equal((await b.client.files.get(upload.fileId)).state,'materialized',label);
        assert.equal(a.peer.pending,0,label);
      }finally{await pair.close();}
    }
    t.diagnostic('14 SIGKILL interruptions across sender, shared log and receiver');
  });
}
