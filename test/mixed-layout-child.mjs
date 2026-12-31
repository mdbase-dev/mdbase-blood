// Run one Node checkout step on real files and die immediately after the
// selected syscall. Step names match test/journal_probe.blood: "park" moves a
// directory into the journal and "place" moves one out of it.
import fs from 'node:fs';
import {basename} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';

const [root,cut,action,input]=process.argv.slice(2);
const stop=point=>{if(point===cut)process.kill(process.pid,'SIGKILL');};
const {renameSync,linkSync,unlinkSync}=fs;
const number=path=>basename(path).split('.')[0];
const pinned=(path,suffix)=>path.includes('/.mdbase-blood-txn/')&&path.endsWith(suffix);

fs.renameSync=(from,to)=>{
  renameSync(from,to);
  const file=basename(to);
  if(file==='checkout.json'){
    const {payload}=JSON.parse(fs.readFileSync(to,'utf8'));
    stop(payload.capturing?'capturing':payload.writing?'projecting':'checkpoint');
  }else if(file==='.mdbase-blood-txn')stop('published');
  else if(file.startsWith('.mdbase-blood-retired-'))stop('retired');
  else if(pinned(to,'.old'))stop('backup-'+number(to));
  else if(pinned(to,'.dir'))stop('park-'+number(to));
  else if(pinned(from,'.dir'))stop('place-'+number(from));
};
fs.linkSync=(from,to)=>{
  linkSync(from,to);
  if(pinned(from,'.new'))stop('install-'+number(from));
  if(pinned(from,'.old'))stop('restore-'+number(from));
  if(basename(to)==='committed')stop('committed');
  if(basename(to).startsWith('recover-'))stop('recovery-claimed');
};
fs.unlinkSync=path=>{
  unlinkSync(path);
  if(typeof path!=='string')return;
  if(pinned(path,'.new'))stop('release-new');
  if(pinned(path,'/0.old'))stop('release-old');
  if(path.endsWith('.md'))stop('recovery-unlink');
};
syncBuiltinESMExports();

const {loadEngine}=await import('../lib/node.mjs');
const {ReplicaFolder}=await import('mdbase-blood/replica-folder');
const {SQLiteFileStore,StoredReplicaLog}=await import('mdbase-blood/replica-store');
const engine=await loadEngine('wasm');
// Opening a folder recovers it, as `checkout recover` does natively.
const folder=ReplicaFolder.open(engine,root);
try{
  if(action==='sync'){
    const options=JSON.parse(input);
    const log=StoredReplicaLog.open(engine,options.log);
    try{
      const sharedFiles=new SQLiteFileStore(options.shared_files);
      try{await folder.sync(log,{sharedFiles});}finally{sharedFiles.close();}
    }finally{log.close();}
  }
}finally{folder.close();}
throw Error('Missing crash point '+cut);
