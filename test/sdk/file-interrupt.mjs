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

const probe=process.env.MDBASE_PEER_PROBE;
const cli=process.env.MDBASE_PEER_BINARY;
const cases=[['native','wasm'],['wasm','native']];
if(probe&&cli){
  for(const backend of ['native','wasm'])cases.push(['standalone',backend],[backend,'standalone']);
}

// Use the real CLI with a test-only SQLite probe when cutting the process.
// The program that resumes it is always a shipping build.
function nativeExchange(directory,keys,point,fileId=keys.fileId){
  const {alice,bob,mutationId}=keys;
  const db=name=>join(directory,name+'.sqlite');
  const files=device=>db('objects-'+device);
  const stores=device=>({log:db('log'),files:files(device),shared_files:db('shared')});
  const armed=Number.isInteger(point);
  const actions=[
    ['put-file',alice,{files:files(alice),file_id:fileId,path,id:mutationId},
      ['before-object','object','before-commit','commit']],
    ['sync',alice,stores(alice),['before-object','object','before-commit','commit','before-second','second']],
    ['sync',bob,stores(bob),['before-commit','commit','before-object','object']],
  ];
  for(const [command,device,args,cuts] of actions){
    const cut=armed&&point<cuts.length?cuts[point]:undefined;
    const result=spawnSync(cut?probe:cli,['peer',command,db(device),JSON.stringify(args),'--apply'],{
      env:{...process.env,MDBASE_TEST_KILL_AFTER:cut?'peer-'+cut:undefined},timeout:30000,encoding:'utf8',
      input:command==='put-file'?data:undefined,
    });
    if(cut)return result;
    assert.equal(result.status,0,[command,result.error,result.signal,result.stdout,result.stderr].join(' '));
    assert.equal(JSON.parse(result.stdout).valid,true);
    point-=cuts.length;
  }
  assert(!armed,'no native interruption selected');
  const args={file_id:fileId,files:files(bob),if_revision:digest};
  const got=spawnSync(cli,['peer','get-file',db(bob),JSON.stringify(args)],{timeout:30000});
  assert.equal(got.status,0,String(got.stderr));
  assert.deepEqual(new Uint8Array(got.stdout),data);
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
}else for(const [backend,other] of cases){
  test(backend+' attachment exchange recovers on '+other+' at all seven storage boundaries',{timeout:180000},async t=>{
    const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','attachments-'));
    const engine=await loadEngine(other==='standalone'?backend:other);
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    for(let cut=0;cut<boundaries.length*2;cut++){
      const input={collection:sdk.uuidv7(),alice:sdk.uuidv7(),bob:sdk.uuidv7(),mutationId:sdk.uuidv7(),fileId:sdk.uuidv7()};
      const directory=mkdtempSync(join(root,'exchange-'));
      const label=(cut%2?'after ':'before ')+boundaries[Math.floor(cut/2)];
      if(backend==='standalone')await (await start(engine,directory,input)).close();
      const result=backend==='standalone'?nativeExchange(directory,input,cut):spawnSync(process.execPath,['--no-warnings',fileURLToPath(import.meta.url),
        'cut',backend,directory,JSON.stringify(input),String(cut)],{timeout:60000,encoding:'utf8'});
      assert.equal(result.signal,'SIGKILL',label+' '+(result.stderr||result.error||result.status));
      let pair=await start(engine,directory,input);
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
        if(other==='standalone'){
          const id=Object.keys(a.peer.view().visible.objects??{})[0]??input.fileId;
          await pair.close();
          nativeExchange(directory,input,undefined,id);
          pair=await start(engine,directory,input);
        }
        // Replay the *same* SDK request even if the mutation was committed.
        const upload=await pair.a.client.files.upload(path,data,{mutationId:input.mutationId});
        await pair.a.host.sync();
        await pair.b.host.sync();
        assert.equal((await upload.confirmed).seq,1,label);
        assert.equal(pair.log.head.seq,1,label);
        assert.deepEqual(pair.a.peer.head,pair.log.head,label);
        assert.deepEqual(pair.b.peer.head,pair.log.head,label);
        assert.deepEqual(await pair.b.client.files.download(upload.fileId),data,label);
        assert.equal((await pair.b.client.files.get(upload.fileId)).state,'materialized',label);
        assert.equal(pair.a.peer.pending,0,label);
      }finally{await pair.close();}
    }
    t.diagnostic('14 SIGKILL interruptions across sender, shared log and receiver');
  });
}
