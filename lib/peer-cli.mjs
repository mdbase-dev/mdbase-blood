// Linux folder host for the portable Blood protocol. Log files are trusted
// SQLite databases. A missing path never starts a second history by accident.
import {closeSync,fsyncSync,linkSync,mkdtempSync,openSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {source,stat,decoder} from './files.mjs';
import {flushDirectory,unsafe} from './host-lock.mjs';
import {ReplicaFolder,validateFolderState} from './replica-folder.mjs';
import {SQLiteFileStore,StoredReplicaLog,storedReader} from './replica-store.mjs';
import {ReplicaLog,ReplicaError} from './replica.mjs';
import {parse} from './engine.mjs';

const sizes={init:2,join:2,edit:2,capture:0,recover:0,status:0,export:0,sync:1,log:1,import:2,resolve:1,attachment:2};
const limit=64*1024*1024;
function requireArg(ok,detail){if(!ok)throw Error(detail);}
function read(path){
  const text=path==='-'?decoder.decode(readFileSync(0)):source(path,limit);
  requireArg(Buffer.byteLength(text)<=limit,'Input exceeds 64 MiB');
  return text;
}
function pathFor(path,root,create){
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
function sharedPath(path,log,root,create){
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
    '. Only the first sync creates them, with --create-only');
  return file;
}
// A store doesn't name its collection. Bytes are always shared before the
// log mentions them, so a store with none of them is probably the wrong one.
function related(files,objects={}){
  const blobs=Object.values(objects).filter(o=>o.content?.kind==='blob');
  return {any:blobs.length>0,found:blobs.some(o=>files.has(o.content.revision))};
}
function openShared(file,objects){
  const files=new SQLiteFileStore(file);
  const {any,found}=related(files,objects);
  if(!any||found)return files;
  files.close();
  throw Error('The shared files have none of the attachments in this log. Check --shared-files');
}
function createShared(file,objects){
  const reused=!!stat(file)?.size;
  if(!stat(file))closeSync(openSync(file,'wx',0o600));
  const files=new SQLiteFileStore(file);
  // An interrupted first sync leaves some of these bytes and no log.
  if(reused&&!related(files,objects).found){
    files.close();
    throw Error('Shared files exist. Choose a fresh filename');
  }
  flushDirectory(dirname(file));
  return files;
}
function openLog(engine,path,root,seed,archive){
  const file=pathFor(path,root,!!seed);
  if(!seed)return StoredReplicaLog.open(engine,file);
  // Create the entire verified database under a private name first. This
  // keeps an empty genesis out of circulation during the initial import.
  const directory=dirname(file);
  const staging=mkdtempSync(join(directory,'.blood-log-'));
  const temporary=join(staging,'seed.sqlite');
  try{
    closeSync(openSync(temporary,'wx',0o600));
    const db=new StoredReplicaLog(engine,temporary,seed);
    try{if(archive)db.extend(archive);}finally{db.close();}
    const fd=openSync(temporary,'r');
    try{fsyncSync(fd);}finally{closeSync(fd);}
    pathFor(file,root,true);
    linkSync(temporary,file);
    unlinkSync(temporary);
    flushDirectory(directory);
  }finally{rmSync(staging,{force:true,recursive:true});}
  return StoredReplicaLog.open(engine,file);
}
function statusOf(peer){
  const view=typeof peer.view==='function'?peer.view():peer.view;
  const {held,dirty,conflicts,visible,deferred,pending_records,head,pending}=view;
  const status={collection:peer.collection,device:peer.device,head,pending,
    ids:visible.ids,pending_records,dirty,held,deferred,conflicts};
  if(view.attachments){
    status.missing=view.missing;
    status.attachments=Object.fromEntries(Object.entries(visible.objects??{}).map(
      ([id,{path,content}])=>[id,{path,revision:content?.revision,size:content?.size}]));
  }
  for(const key of ['record_holds','file_holds','reviewable'])if(view[key]!==undefined)status[key]=view[key];
  return status;
}
function mutation(path){
  const input=parse(read(path));
  const value=Array.isArray(input)?{ops:input}:input?.op?{ops:[input]}:input;
  requireArg(value&&Array.isArray(value.ops)&&value.ops.length,'Expected an operation, an array or a mutation with ops');
  const {ops,...options}=value;
  for(const key of Object.keys(options))requireArg(['clock_ms','seed','timezone','validation','conflict_mode','source'].includes(key),
    'Unknown mutation option '+key);
  options.clock_ms??=Date.now();
  options.seed??=randomBytes(32).toString('hex');
  return {ops,options};
}
function compatible(log,peer){
  if(log.collection!==peer.collection)throw new ReplicaError({code:'wrong_collection'});
  log.read(peer.head,{limit:1});
}
function report(peer,extra){
  const summary=statusOf(peer);
  return {valid:!summary.held.length&&!summary.deferred.length&&!summary.missing?.length&&extra?.receipt?.state!=='rejected',...summary,...extra};
}
// The log can arrive before the bytes. The folder then keeps its previous
// complete snapshot, so report what it waits for instead of only failing.
async function exchange(peer,log,options){
  try{return report(peer,{exchange:await peer.sync(log,options)});}
  catch(error){
    if(error.code!=='file_missing'||!peer.view().missing?.length)throw error;
    return report(peer,{valid:false,error:'file_missing'});
  }
}
export async function peerCommand(engine,args,flags){
  const [action,...params]=args,[a,b]=params;
  requireArg(action==='accept'?params.length>0:Object.hasOwn(sizes,action)&&params.length===sizes[action],
    'Unknown peer operation or wrong argument count. See --help');
  const mustWrite=!['status','export','log'].includes(action);
  requireArg(mustWrite===!!flags.apply,mustWrite?'This peer command needs --apply':'Unexpected --apply on a read');
  const create=flags['create-only'];
  const dbOnly=action==='log'||action==='import';
  const directory=flags.directory;
  requireArg(!dbOnly||directory==='.',action+' takes an explicit database path without -C');
  requireArg(!create||['sync','import'].includes(action),'Unexpected --create-only');
  const options={};
  for(const k of Object.keys(flags))requireArg(['directory','apply','create-only','compact','native','limit','attachments','shared-files'].includes(k),'Unexpected --'+k);
  if(flags.limit!==undefined){
    requireArg((action==='sync'||action==='join')&&/^[1-9]\d*$/.test(flags.limit)&&Number(flags.limit)<=64,
      'Only join and sync take a page limit from 1 to 64');
    options.limit=Number(flags.limit);
  }
  const mixed=!!flags.attachments,shared=flags['shared-files'];
  requireArg(!mixed||action==='init'||action==='join','Choose --attachments when a device runs init or join');
  requireArg(shared===undefined||action==='sync'||action==='join','Only join and sync take --shared-files');
  requireArg(action!=='join'||mixed===(shared!==undefined),'To join with attachments, use --attachments and --shared-files FILE together');
  let peer,log,files;
  try{
    if(action==='log'){
      log=storedReader(engine,pathFor(a));
      return parse(log.serialize());
    }
    if(action==='import'){
      const archive=read(b);
      const incoming=ReplicaLog.restore(engine,archive);
      const {collection,initial}=parse(incoming.serialize());
      validateFolderState(engine,initial);
      validateFolderState(engine,incoming.view().confirmed);
      log=openLog(engine,a,undefined,create?{collection,initial}:null,archive);
      if(create)return {valid:true,collection,added:incoming.head.seq,head:incoming.head};
      return {valid:true,collection,...log.extend(archive)};
    }
    if(action==='init'){
      peer=ReplicaFolder.create(engine,directory,{collection:a,device:b,...(mixed?{attachments:true}:{})});
      return report(peer);
    }
    if(action==='join'){
      const file=mixed?sharedPath(shared,pathFor(a,directory),directory):undefined;
      log=openLog(engine,a,directory);
      const {collection,initial}=parse(log.serialize());
      const {confirmed}=log.view();
      requireArg(mixed||!(initial.objects||confirmed.objects||confirmed.file_tombstones),
        'This log has attachments. Join with --attachments and --shared-files FILE');
      validateFolderState(engine,confirmed,mixed);
      if(mixed)options.sharedFiles=files=openShared(file,confirmed.objects);
      peer=ReplicaFolder.create(engine,directory,{collection,initial,device:b,...(mixed?{attachments:true}:{})});
      return await exchange(peer,log,options);
    }
    const edit=action==='edit'?mutation(b):undefined;
    const choices=action==='resolve'?parse(read(a)):undefined;
    requireArg(action!=='resolve'||Array.isArray(choices),'Expected an array with one choice per hold');
    if(!mustWrite){
      let saved;
      try{saved=ReplicaFolder.inspect(engine,directory);}
      catch(error){
        if(error.code==='recovery_required')error.message+='. Run peer recover --apply to finish or see what is missing';
        throw error;
      }
      if(action==='export'){
        requireArg(!saved.view.dirty.length,'Capture outside edits with peer capture --apply before exporting');
        return parse(saved.archive);
      }
      return report(saved);
    }
    peer=ReplicaFolder.open(engine,directory);
    if(action==='sync'){
      if(create)requireArg(peer.head.seq===0,'Import the existing shared log before syncing this device');
      requireArg(peer.attachments===(shared!==undefined),peer.attachments
        ?'This checkout has attachments. Sync with --shared-files FILE'
        :'This checkout was created without --attachments');
      const initial=create?peer.initial:undefined;
      if(shared!==undefined){
        const file=sharedPath(shared,pathFor(a,directory,create),directory,create);
        if(create){
          // Nobody can join before the first bytes are in place.
          files=createShared(file,initial.objects);
          await peer.publishInitial(files);
        }else{
          log=openLog(engine,a,directory);
          compatible(log,peer);
          const {confirmed,missing}=peer.view();
          files=openShared(file,missing.length?undefined:confirmed.objects);
        }
        options.sharedFiles=files;
      }
      log??=openLog(engine,a,directory,create?{collection:peer.collection,initial}:null);
      compatible(log,peer);
      return await exchange(peer,log,options);
    }
    if(action==='accept')return report(peer,{written:peer.acceptRemote(params)});
    // A choice names the exact versions reviewed, so its own key adds nothing.
    if(action==='resolve'){
      const key=engine({op:'replica_choice_key',choices});
      if(!key.valid)throw new ReplicaError(key.error);
      return report(peer,peer.resolveHolds(key.id,choices));
    }
    if(action==='attachment'){
      const target=join(realpathSync(dirname(resolve(b))),basename(b));
      requireArg(relative(realpathSync(directory),target).startsWith('../'),'Save the copy outside the checkout');
      const bytes=peer.attachment(a);
      requireArg(bytes,'This device has no attachment with revision '+a);
      writeFileSync(target,bytes,{flag:'wx',mode:0o600});
      return {valid:true,revision:a,size:bytes.byteLength,file:target};
    }
    if(action==='edit'){
      const replayed=peer.receipt(a)!==undefined;
      const receipt=peer.submit(a,edit.ops,edit.options);
      return report(peer,{receipt,replayed});
    }
    if(action==='capture')return report(peer,{receipt:peer.capture()??null});
    return report(peer);
  }finally{
    try{peer?.close();}finally{try{log?.close();}finally{files?.close();}}
  }
}
