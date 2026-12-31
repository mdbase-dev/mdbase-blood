// One private Blood session per handle, with a public version belonging to
// the durable log. A candidate is never returned to another caller until
// its version has been published. No SQL transaction crosses an await.
import {isDeepStrictEqual} from 'node:util';
import {readFile} from 'node:fs/promises';
import {HistoryLog,decode,failure} from './history-log.mjs';
import {parse,stringify,formatReply} from './engine.mjs';
import {change} from './history.mjs';
import {openHistory} from './native-session.mjs';
import {queryPages} from './collection.mjs';
import {wasmHistories,replayReceipts} from './resident-history.mjs';

function keyOf(key){
  if(typeof key!=='string' || !key || !key.isWellFormed() || key.includes('\0')){
    throw TypeError('Supply a nonempty string key for this write');
  }
  return key;
}
function versionOf(n){
  if(!Number.isSafeInteger(n)||n<0)throw RangeError('Expected a nonnegative safe integer version');
  return n;
}
function checkVersion(guard,version){
  if(typeof guard==='bigint')guard=Number(guard);
  if(guard!==undefined && versionOf(guard)!==version)throw failure('concurrent_modification',{version});
}
function result(row,replayed){
  const {key,from,version,entries}=decode(row);
  return {key,from,version,entries,replayed};
}
function corrupt(reason,version){
  return failure('history_corrupt',{reason,version});
}

async function replay(log,session,from,until,visit){
  let {version,digest}=from;
  if(version>until.version)throw corrupt('history moved backwards',version);
  while(version<until.version){
    const rows=log.range(version,until.version,64);
    if(!rows.length)throw corrupt('missing edit',version);
    for(const row of rows){
      if(row.parent!==version||row.previous!==digest)throw corrupt('edit order',row.version);
      const commit=decode(row);
      let received;
      try{received=await session[replayReceipts](commit.mutations,commit.entries);}
      catch(error){
        if(!error.cause?.error)throw error;
        if(error.cause.error.code==='receipt_mismatch')throw failure('receipt_mismatch',{version:version+error.cause.index+1});
        throw failure('history_rejected',{version:version+(error.cause.index??0)+1,reason:error.cause.error});
      }
      for(const [i,entry] of commit.entries.entries()){
        if(!isDeepStrictEqual(entry,received[i]))throw failure('receipt_mismatch',{version:version+i+1});
      }
      if(visit)await visit(commit,session);
      version=row.version;
      digest=row.digest;
    }
  }
  if(until.digest!==digest)throw corrupt('head checksum',version);
}

class HistoryStore {
  #log;
  #open;
  #initial;
  #root;
  #session;
  #tip;
  #last=0;
  #queued=Promise.resolve();
  #closing;
  constructor(log,open,header){
    this.#log=log;
    this.#open=seed=>open(seed,{admission:header.admission});
    this.#root=header.root;
    this.#initial=header.initial;
  }
  get version(){return this.#last;}
  #enqueue(task){
    if(this.#closing)return Promise.reject(Error('History store is closed'));
    const value=this.#queued.then(task);
    this.#queued=value.catch(()=>{});
    return value;
  }
  async #discard(){
    const session=this.#session;
    this.#session=undefined;
    this.#tip=undefined;
    if(session)await session.close();
  }
  async #sync(){
    const head=this.#log.head();
    if(head.root!==this.#root)throw corrupt('replaced collection',head.version);
    try{
      if(!this.#session){
        const saved=this.#log.saved(head);
        this.#session=await this.#open(saved?.state??parse(this.#initial));
        this.#tip=saved?{version:saved.version,digest:saved.digest}:{version:0,digest:this.#root};
      }
      await replay(this.#log,this.#session,this.#tip,head);
      this.#tip=head;
      this.#last=head.version;
      return head;
    }catch(error){await this.#discard();throw error;}
  }
  refresh(){return this.#enqueue(async()=>(await this.#sync()).version);}
  #atHead(guard,fn){
    return this.#enqueue(async()=>{
      const head=await this.#sync();
      checkVersion(guard,head.version);
      try{return await fn(this.#session,head);}
      catch(error){
        if(error.cause?.error)error.cause.version=head.version;
        throw error;
      }
    });
  }
  checkpoint({ifVersion}={}){return this.#atHead(ifVersion,h=>h.checkpoint());}
  saveCheckpoint({ifVersion}={}){
    return this.#atHead(ifVersion,async(h,head)=>{
      const encoded=formatReply(await h.checkpoint());
      if(!this.#log.save(head,encoded))throw failure('concurrent_modification',{version:this.#log.head().version});
      return head.version;
    });
  }
  holder(id){return this.#atHead(undefined,h=>h.holder(id));}
  deleted(id){return this.#atHead(undefined,h=>h.deleted(id));}
  lookup(path){return this.#atHead(undefined,h=>h.lookup(path));}
  read(path){return this.#atHead(undefined,h=>h.read(path));}
  indexManifest(options={}){
    const copy=structuredClone(options);
    return this.#atHead(undefined,h=>h.indexManifest(copy));
  }
  indexRows(options={}){
    const copy=structuredClone(options);
    return this.#atHead(undefined,h=>h.indexRows(copy));
  }
  indexKeys(entries,maxBytes){
    const copy=structuredClone(entries);
    return this.#atHead(undefined,h=>h.indexKeys(copy,maxBytes));
  }
  page(options={},after){
    const [query,token]=structuredClone([options,after]);
    return this.#atHead(undefined,(h,head)=>{
      query['x-blood-store']={version:head.version,digest:head.digest};
      return h.page(query,token);
    });
  }
  pages(query={}){return queryPages(this,query);}
  profile(options={}){
    const query=structuredClone(options);
    return this.#atHead(undefined,h=>h.profile(query));
  }
  explain(options={}){
    const query=structuredClone(options);
    return this.#atHead(undefined,h=>h.explain(query));
  }
  query(options={}){
    const query=structuredClone(options);
    return this.#atHead(undefined,h=>h.query(query));
  }
  executeBase(path,options={}){
    const query=structuredClone(options);
    return this.#atHead(undefined,h=>h.executeBase(path,query));
  }
  explainBase(path,options={}){
    const query=structuredClone(options);
    return this.#atHead(undefined,h=>h.explainBase(path,query));
  }
  plan(operations,{ifVersion}={}){
    const input=structuredClone(operations);
    return this.#atHead(ifVersion,async(h,head)=>({...await h.plan(input),version:head.version}));
  }
  preview(ops,{ifVersion,...options}={}){
    const mutation=structuredClone(change(ops,options));
    return this.#atHead(ifVersion,h=>h.preview(mutation.ops,mutation));
  }
  submit(ops,options={}){
    return this.append(ops,{details:true,...options,source:'api',stage:'submit'});
  }
  capture(ops,options={}){
    return this.append(ops,{details:true,...options,source:'external',stage:'submit'});
  }
  append(ops,options={}){return this.extend([change(ops,options)],options);}
  async extend(mutations,{key,ifVersion}={}){
    keyOf(key);
    if(!Array.isArray(mutations)||!mutations.length)throw TypeError('Expected a nonempty array of mutations');
    // Capture the request before the first await. Insertion order can affect
    // YAML, so key reuse requires the exact same serialized mutation array.
    const request=stringify({op:'record_history',mutations});
    const input=parse(request).mutations;
    return this.#enqueue(async()=>{
      for(;;){
        const head=await this.#sync();
        const prior=this.#log.edit(key);
        if(prior){
          if(prior.version>head.version){
            if(prior.version>this.#log.head().version)throw corrupt('edit after head',prior.version);
            continue;
          }
          if(prior.request!==request)throw failure('key_reused',{key,version:prior.version});
          return result(prior,true);
        }
        checkVersion(ifVersion,head.version);
        let entries;
        try{entries=await this.#session.extend(input);}
        catch(error){
          if(!error.cause?.error){await this.#discard();throw error;}
          // A concurrent publication can change a decision or have already
          // accepted this request. Resolve the idempotency key first.
          if(this.#log.head().version!==head.version)continue;
          error.cause.version=head.version;
          throw error;
        }
        let row;
        try{row=this.#log.append(head,key,request,entries);}
        catch(error){await this.#discard();throw error;}
        if(!row){
          // Another writer won. The candidate only lives in our private
          // session. Reopen it before reconsidering the request.
          await this.#discard();
          continue;
        }
        this.#last=row.version;
        this.#tip={version:row.version,digest:row.digest};
        return {key,from:row.parent,version:row.version,entries,replayed:false};
      }
    });
  }
  receipt(key){
    return this.#atHead(undefined,(_h,head)=>{
      const row=this.#log.edit(keyOf(key));
      return row && row.version<=head.version?result(row,true):undefined;
    });
  }
  changes({after=0,limit=100}={}){
    return this.#atHead(undefined,(_h,head)=>{
      if(!Number.isSafeInteger(limit)||limit<1)throw RangeError('Expected a positive limit');
      return this.#log.range(versionOf(after),head.version,limit).map(decode);
    });
  }
  conflicts({includeDismissed=false}={}){
    return this.#enqueue(async()=>{
      for(;;){
        const head=await this.#sync();
        const items=this.#log.conflicts(includeDismissed);
        if(this.#log.head().version!==head.version)continue;
        return items.map(({version,ordinal,origin,detail,dismissed})=>({
          version,ordinal,key:origin,conflict:parse(detail),dismissedBy:dismissed
        }));
      }
    });
  }
  async #verify(archive){
    for(;;){
      const head=await this.#sync();
      const header=this.#log.header();
      if(header.root!==this.#root)throw corrupt('replaced collection',head.version);
      if(head.version!==header.version)continue;
      const saved=this.#log.saved(head);
      const initial=parse(header.initial);
      const verifier=await this.#open(initial);
      try{
        const all=[];
        const checkSaved=async(version,h)=>{
          if(saved?.version===version && !isDeepStrictEqual(saved.state,await h.checkpoint())){
            throw corrupt('checkpoint differs from replay',version);
          }
        };
        await checkSaved(0,verifier);
        await replay(this.#log,verifier,{version:0,digest:this.#root},head,async(commit,h)=>{
          all.push(commit);
          await checkSaved(commit.version,h);
        });
        if(!isDeepStrictEqual(await this.#session.checkpoint(),await verifier.checkpoint())){
          throw corrupt('head differs from replay',head.version);
        }
        if(!this.#log.verifyProjection(head,all))continue;
        if(archive)return {format:'mdbase-blood/record-history/1',initial,
          mutations:all.flatMap(row=>row.mutations),entries:all.flatMap(row=>row.entries)};
        return {version:head.version,commits:all.length,checkpoint:saved?.version??null};
      }finally{await verifier.close();}
    }
  }
  verify(){return this.#enqueue(()=>this.#verify(false));}
  archive(){return this.#enqueue(()=>this.#verify(true));}
  close(){
    return this.#closing??=this.#queued.then(async()=>{
      try{await this.#discard();}
      finally{this.#log.close();}
    });
  }
  async [Symbol.asyncDispose](){await this.close();}
}

export async function openHistoryStore(path,{initial,backend='wasm',admission,executable,wasm}={}){
  if(!['native','wasm'].includes(backend))throw TypeError('Expected wasm or native');
  if(admission!==undefined && !['synced','local'].includes(admission))throw TypeError('Expected synced or local admission');
  if(initial!==undefined && !initial?.files)throw TypeError('Invalid initial history');
  const input=initial===undefined?undefined:structuredClone(initial);
  const open=backend==='native'?(seed,opts)=>openHistory(seed,{...opts,backend,executable}):
    await wasmHistories(wasm??await readFile(new URL('../build/mdbase.wasm',import.meta.url)));
  const log=new HistoryLog(path);
  let store;
  try{
    let canonical;
    if(!log.initialized()||input!==undefined){
      const start=await open(input??{files:{}},{admission:admission??'synced'});
      try{canonical=formatReply(await start.checkpoint());}
      finally{await start.close();}
      log.initialize(canonical,admission??'synced');
    }
    const header=log.header();
    if(input!==undefined && canonical!==header.initial)throw failure('initial_state_mismatch');
    if(admission!==undefined && header.admission!==admission)throw failure('admission_mismatch');
    store=new HistoryStore(log,open,header);
    await store.refresh();
    return store;
  }catch(error){
    if(store)await store.close();
    else log.close();
    throw error;
  }
}
