// Test-only process. Stop around the actual SQLite calls and publication,
// with neither a second copy implementation nor a hook in shipped code.
import {DatabaseSync} from 'node:sqlite';
import {readSync,writeSync} from 'node:fs';
import subprocess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {SQLiteFileStore} from '../lib/stored-files.mjs';
import {loadEngine} from '../lib/node.mjs';

function interrupt(point){
  if(process.env.MDBASE_TEST_KILL_AFTER===point)process.kill(process.pid,'SIGKILL');
  if(process.env.MDBASE_TEST_PAUSE===point){
    writeSync(1,'paused\n');
    if(!readSync(0,new Uint8Array(1)))throw Error('test gate closed');
  }
}
const exec=DatabaseSync.prototype.exec,put=SQLiteFileStore.prototype.put,invoke=subprocess.spawnSync;
let copying=false;
SQLiteFileStore.prototype.put=function(...args){
  interrupt('peer-before-object');
  const result=put.apply(this,args);
  copying=true;
  interrupt('peer-object');
  return result;
};
DatabaseSync.prototype.exec=function(sql){
  const installing=copying&&sql==='COMMIT';
  if(installing)interrupt('repair-before-commit');
  const result=exec.call(this,sql);
  if(installing){copying=false;interrupt('repair-commit');}
  return result;
};
subprocess.spawnSync=function(command,args,options){
  const publishing=args[0]==='--host-publish-database';
  if(publishing)interrupt('repair-before-publish');
  const result=invoke(command,args,options);
  if(publishing&&result.status===0)interrupt('repair-published');
  return result;
};
syncBuiltinESMExports();
const {ReplicaFolder}=await import('../lib/replica-folder.mjs');
const [backend,root,log,sharedFiles,action]=process.argv.slice(2);
const report=ReplicaFolder.repair(await loadEngine(backend),root,{log,sharedFiles,apply:true,create:action==='create'});
process.stdout.write(JSON.stringify(report)+'\n');
