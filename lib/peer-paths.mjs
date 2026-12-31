// Resolve and check paths before opening either SQLite database.
import {closeSync,constants,fsyncSync,fstatSync,lstatSync,openSync,realpathSync,unlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {stat} from './files.mjs';
import {unsafe} from './host-lock.mjs';

function requireArg(ok,detail){if(!ok)throw Error(detail);}
export function pathFor(path,root,create){
  requireArg(path.endsWith('.sqlite'),'Choose a shared log filename ending in .sqlite');
  const file=join(realpathSync(dirname(resolve(path))),basename(path));
  if(root){
    const dir=relative(realpathSync(root),file);
    requireArg(dir.startsWith('../'),'Keep the shared log outside the Markdown folder');
  }
  for(const suffix of ['','-wal','-shm','-journal']){
    const entry=stat(file+suffix);
    if(entry&&(!entry.isFile()||entry.nlink!==1))throw unsafe(file+suffix);
    if(create)requireArg(!entry,'Log or sidecar exists. Choose a fresh filename');
  }
  return file;
}
// The shared bytes get the same path checks as the log. A store inside any
// checkout is either that device's private copy or a file it would track.
export function sharedPath(path,log,root,create){
  const file=pathFor(path,root);
  requireArg(file!==log,'Use separate files for the log and the shared attachments');
  for(const [name,target] of [['log',log],['shared files',file]]){
    for(let dir=dirname(target);;dir=dirname(dir)){
      requireArg(!stat(join(dir,'.mdbase','blood-replica')),'Keep the '+name+' outside every checkout');
      if(dir===dirname(dir))break;
    }
  }
  // Never start an empty store because of a mistyped name.
  requireArg(create||stat(file)?.size,'Missing shared files '+JSON.stringify(path)+
    '. Use --create-only for a first sync or an explicit repair');
  return file;
}

// As with --host-lock-fd3, use the existing native helper for an operation
// Node does not expose. An interrupted link/unlink would leave two names,
// making every subsequent open reject the database as hard-linked.
const helper=fileURLToPath(new URL('../build/mdbase',import.meta.url));
export function createDatabase(file,guard,build){
  const path=join(dirname(file),'.blood-database-'+randomUUID()+'.tmp');
  const fd=openSync(path,'wx',0o600);
  let identity;
  try{identity=fstatSync(fd,{bigint:true});}finally{closeSync(fd);}
  const ours=info=>info?.isFile()&&info.nlink===1n&&info.dev===identity.dev&&info.ino===identity.ino;
  try{
    const answer=build(path);
    const db=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      if(!ours(fstatSync(db,{bigint:true})))throw unsafe(path);
      fsyncSync(db);
    }finally{closeSync(db);}
    guard();
    const result=spawnSync(helper,['--host-publish-database',path,file,'--apply'],{encoding:'utf8'});
    if(result.error)throw result.error;
    if(result.status!==0||!ours(lstatSync(file,{bigint:true,throwIfNoEntry:false})))
      throw Error('Cannot publish database. Check for a competing writer or an existing store');
    return answer;
  }finally{
    if(ours(lstatSync(path,{bigint:true,throwIfNoEntry:false})))unlinkSync(path);
  }
}
