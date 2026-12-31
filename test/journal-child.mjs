// Exercise actual filesystem transitions in a disposable child process.
// End it immediately AFTER the selected syscall, bypassing JS finally blocks.
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const [root,cut,phase] = process.argv.slice(2);
function stop(point) {
  if (point===cut) process.kill(process.pid,'SIGKILL');
}
const {renameSync,linkSync,unlinkSync} = fs;
fs.renameSync = (from,to)=>{
  renameSync(from,to);
  const file = basename(to);
  if (phase==='replica'&&file==='checkout.json'){
    const {payload}=JSON.parse(fs.readFileSync(to,'utf8'));
    if(payload.capturing)stop('capturing');
    else if(payload.writing)stop('projecting');
    else if(payload.starting)stop('starting');
    else stop('checkpoint');
  }
  if (file==='.mdbase-blood-txn') stop('published');
  if (file.endsWith('.old')) stop('backup-'+file.split('.')[0]);
  if (file.startsWith('.mdbase-blood-retired-')) stop('retired');
};
fs.linkSync = (from,to)=>{
  linkSync(from,to);
  const file = basename(from);
  if (file.endsWith('.new')) stop('install-'+file.split('.')[0]);
  if (file.endsWith('.old')) stop('restore-'+file.split('.')[0]);
  if (basename(to)==='committed') stop('committed');
  if (basename(to).startsWith('recover-')) stop('recovery-claimed');
};
fs.unlinkSync = path=>{
  unlinkSync(path);
  if (typeof path!=='string')return;
  if (path.endsWith(phase==='local'||phase==='replica'?'1.new':'0.new')) stop('release-new');
  if (path.endsWith('0.old')) stop('release-old');
  if (path.endsWith('.md')) stop('recovery-unlink');
};
syncBuiltinESMExports();

if(phase==='replica'){
  const {interruptReplica}=await import('./replica-folder-child.mjs');
  await interruptReplica(root,process.argv[5],process.argv[6],stop);
  throw Error('Missing replica crash point '+cut);
}
const publication=phase==='publication';
if(phase==='local'||phase==='resolve'||phase==='events'||publication||phase==='publication-recover') {
  const {LocalFolder}=await import('../lib/local-folder.mjs');
  const {LocalState}=await import('../lib/local-state.mjs');
  const {prepare,finish}=LocalState.prototype;
  LocalState.prototype.prepare=function(...args){
    stop('before-prepare');
    prepare.apply(this,args);
    stop('prepared');
  };
  let deciding=false;
  LocalState.prototype.finish=function(id,...rest){
    deciding=!!rest[3];
    if(id||deciding)stop('before-identity');
    finish.call(this,id,...rest);
    if(id||deciding)stop('identity');
    deciding=false;
  };
  if(publication){
    const {StatementSync,DatabaseSync}=await import('node:sqlite');
    const {run}=StatementSync.prototype;
    const {exec}=DatabaseSync.prototype;
    StatementSync.prototype.run=function(...args){
      const result=run.apply(this,args);
      if(deciding&&this.sourceSQL.startsWith('UPDATE local_publication '))stop('during-identity');
      return result;
    };
    DatabaseSync.prototype.exec=function(sql){
      if(deciding&&sql==='COMMIT')stop('before-commit');
      return exec.call(this,sql);
    };
  }
  const folder=await LocalFolder.open(root,null,{
    backend:process.argv[5],writeCheck:phase==='events'?'events':'folder',
    commitMode:publication?'sqlite':undefined,
  });
  if(phase==='publication-recover'){
    await folder.close();
    throw Error('Missing recovery point '+cut);
  }
  try {
    const result=phase==='resolve'
      ?await folder.call('resolve_hold',{id:(await folder.call('holds',{})).ok[0].id,how:'take_theirs'})
      :phase==='events'||publication?await folder.call('batch',{ops:[{op:'update',target:'A.md',body:'saved\n'}]})
      :await folder.call('batch',{ops:[
      {op:'rename',target:'A.md',to:'C.md'},
      {op:'delete',target:'D.md'},
    ]});
    if(result.error)throw Error(JSON.stringify(result.error));
    throw Error('Missing crash point '+cut);
  } finally { await folder.close(); }
}

const {loadEngine,openDirectory,recoverDirectory} = await import('../lib/node.mjs');
const {edit,options} = await import('./journal-operations.mjs');
const engine = await loadEngine('wasm');
if (phase==='recover') recoverDirectory(engine,root,{apply:true});
else if(phase==='migrate'||phase==='restore-migration') {
  const review=JSON.parse(fs.readFileSync(process.argv[5],'utf8'));
  openDirectory(engine,root).migration({mode:phase==='migrate'?'apply':'restore',review}).apply();
}else openDirectory(engine,root,options).plan(edit).apply();
throw Error('Missing crash point '+cut);
