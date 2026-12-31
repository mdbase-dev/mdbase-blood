// The binary half of a mixed checkout. Paths are classified in Blood. This
// file only enumerates, reads and verifies bytes. A checkout marker names
// revisions, so bytes must be in the private store before it can.
import {createHash} from 'node:crypto';
import {lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {conflict,decoder,rawSource,stat} from './files.mjs';
import {unsafe} from './host-lock.mjs';
import {localFileId} from './local-state.mjs';
import {ReplicaError} from './replica.mjs';
import {SQLiteFileStore} from './stored-files.mjs';
import {SharedFiles} from './sdk/shared-files.mjs';

// The same limits as checked_assets() in Blood. Apply them to the listing
// too, before reading a whole folder of videos just to refuse it.
const maxBytes=64*1024*1024,maxAssets=16384,maxFiles=50000,maxEntries=200000;
const failure=(code,details={})=>{throw new ReplicaError({code,...details});};
export const revisionOf=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const own=(object,key)=>object&&Object.hasOwn(object,key)?object[key]:undefined;

export const changedAssets=(before={},after={})=>[...new Set([...Object.keys(before),...Object.keys(after)])].filter(path=>{
  const a=own(before,path),b=own(after,path);
  return a?.revision!==b?.revision||a?.size!==b?.size;
});
// The file journal describes each side by its length and bare digest.
export const journalData=assets=>Object.fromEntries(Object.entries(assets).map(
  ([path,{revision,size}])=>[path,{bytes:size,hash:revision.slice(7)}]));

const stamp=info=>[info.dev,info.ino,info.size,info.ctimeNs,info.mtimeNs].join(':');

// Symlinks, devices and hidden names are never candidates. A tracked path
// which turns into one of those fails in the caller's removal check.
function ordinary(engine,root,files){
  const names=[],pending=[''];
  let seen=0;
  while(pending.length){
    const prefix=pending.pop(),dir=join(root,prefix);
    const before=lstatSync(dir,{bigint:true});
    if(!before.isDirectory())throw conflict(prefix);
    for(const entry of readdirSync(dir,{withFileTypes:true,encoding:'buffer'})){
      const name=decoder.decode(entry.name);
      if(name.startsWith('.')||name.toLowerCase()==='node_modules')continue;
      if(++seen>maxEntries)failure('folder_too_large');
      if(prefix&&name==='mdbase.yaml')failure('nested_collection',{path:prefix+name});
      if(entry.isDirectory())pending.push(prefix+name+'/');
      else if(entry.isFile()&&!Object.hasOwn(files,prefix+name))names.push(prefix+name);
    }
    if(stamp(before)!==stamp(lstatSync(dir,{bigint:true})))throw conflict(prefix);
  }
  if(!names.length)return names;
  const config=Object.hasOwn(files,'mdbase.yaml')?{'mdbase.yaml':files['mdbase.yaml']}:{};
  const result=engine({op:'replica_assets',action:'paths',files:config,paths:names});
  if(!result.valid)throw new ReplicaError(result.error??{code:'invalid_response'});
  return result.paths.sort();
}

export class CheckoutAssets {
  #engine;
  #root;
  #store;
  #seen=new Map();
  constructor(engine,root,file,{readOnly=false}={}){
    this.#engine=engine;
    this.#root=root;
    for(const suffix of ['','-journal','-wal','-shm']){
      const info=stat(file+suffix);
      if(info&&(!info.isFile()||info.nlink!==1))throw unsafe(file+suffix);
    }
    // Another host only creates this file once it has bytes to keep.
    if(!readOnly||stat(file))this.#store=new SQLiteFileStore(file,{readOnly});
  }
  // Hash the whole selection on every observation, even when the size
  // and stat timestamps appear unchanged. During installation the sole
  // permitted extra link belongs to the matching journal entry.
  observe(files,{installed}={}){
    const paths=ordinary(this.#engine,this.#root,files);
    if(paths.length>maxAssets||paths.length+Object.keys(files).length>maxFiles)failure('folder_too_large');
    let left=maxBytes;
    const found=paths.map(path=>{
      const file=join(this.#root,path);
      const info=lstatSync(file,{bigint:true,throwIfNoEntry:false});
      if(!info?.isFile())throw conflict(path);
      const pending=installed?.get(path);
      if(pending!==undefined){
        const staged=lstatSync(pending,{bigint:true});
        if(!staged.isFile()||info.nlink!==2n||staged.dev!==info.dev||staged.ino!==info.ino)throw unsafe(file);
      }else if(info.nlink!==1n)throw unsafe(file);
      if(info.size>BigInt(left))failure('folder_too_large');
      left-=Number(info.size);
      return {path,file,info,signature:stamp(info)};
    });
    const seen=new Map(),assets=[],ids=[];
    for(const {path,file,info,signature} of found){
      const bytes=rawSource(file,Number(info.size),signature);
      const entry={signature,revision:revisionOf(bytes)};
      seen.set(path,entry);
      assets.push([path,{revision:entry.revision,size:Number(info.size)}]);
      ids.push([path,localFileId({id:info.dev+':'+info.ino,birth:info.birthtimeNs.toString()})]);
    }
    this.#seen=seen;
    return {assets:Object.fromEntries(assets),file_ids:Object.fromEntries(ids)};
  }
  // Secure what was just observed. Any write since then changes the stat
  // or the digest. Never queue a reference to bytes we do not have.
  remember(assets,prior={}){
    for(const [path,{revision,size}] of Object.entries(assets)){
      if(own(prior,path)?.revision===revision&&this.#store.has(revision))continue;
      const bytes=rawSource(join(this.#root,path),size,this.#seen.get(path)?.signature);
      if(revisionOf(bytes)!==revision)throw conflict(path);
      this.#store.put(revision,bytes);
    }
  }
  project(state){
    const result=this.#engine({op:'replica_assets',action:'project',state});
    if(!result.valid)throw new ReplicaError(result.error??{code:'invalid_response'});
    const assets=Object.fromEntries(Object.entries(result.assets).map(([path,{revision,size}])=>[path,{revision,size}]));
    return {assets,object_ids:result.object_ids};
  }
  missing(assets){
    return Object.keys(assets).filter(path=>!this.#store?.has(assets[path].revision)).sort();
  }
  read({revision,size}){
    const bytes=this.get(revision);
    if(!bytes)failure('file_missing');
    if(bytes.byteLength!==size)failure('file_mismatch');
    return bytes;
  }
  get(revision){return this.#store?.get(revision);}
  mode(path){
    const info=stat(join(this.#root,path));
    if(!info?.isFile())throw conflict(path);
    return info.mode&0o777;
  }
  transfer(shared,log,signal,peer){
    if(!shared)failure('file_store_required');
    return new SharedFiles({revisionOf},this.#engine,this.#store,shared,log).begin(log,signal,peer);
  }
  // No log entry ever mentions the files a history started with. Copy them
  // the other way round, with the same checks as a fetch.
  async publish(objects,shared,signal){
    if(!shared)failure('file_store_required');
    const unused={};
    const {fetched}=await new SharedFiles({revisionOf},this.#engine,shared,this.#store,unused).begin(unused,signal).fetch(objects);
    return fetched;
  }
  close(){
    const store=this.#store;
    this.#store=undefined;
    store?.close();
  }
}
