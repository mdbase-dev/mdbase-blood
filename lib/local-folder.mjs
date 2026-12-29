// One instance per worker. No observer can see a staged mutation before the
// file journal and the independent identity transaction have both completed.
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {loadEngine} from './node.mjs';
import {openSession} from './native-session.mjs';
import {assertOk, initialHistory} from './session.mjs';
import {observeDirectory, observedTimes, scanForCommit} from './directory.mjs';
import {observedSource, conflict} from './files.mjs';
import {commit} from './journal.mjs';
import {hostRoot} from './local-root.mjs';
import {failure} from './host-lock.mjs';
import {LocalState, identityDelta, localFileId} from './local-state.mjs';

const seed=()=>randomBytes(32).toString('hex');
const moveWindow=3000;

class ChangeFeed {
  #epoch=randomBytes(8).readBigUInt64LE().toString();
  #version=0;
  #events=[];
  #low=0;
  append(old,delta) {
    const changes=[];
    for(const id of delta.remove) {
      const prior=old.get(id);
      if(prior)changes.push({id,path:prior.path,kind:'remove'});
    }
    for(const {id,path,revision} of delta.put) {
      const prior=old.get(id);
      if(prior?.path!==path || prior?.revision!==revision)changes.push({id,path,kind:'put'});
    }
    changes.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
    this.#events.push({version:this.#version+1,changes});
    this.#version+=2;
    if(this.#events.length>1024)this.#low=this.#events.shift().version;
  }
  since(value) {
    const cursor=this.#epoch+':'+this.#version;
    if(typeof value!=='string')return {cursor,reset:false,changes:[]};
    const [key,v]=value.split(':');
    const n=Number(v);
    if(key!==this.#epoch || !Number.isSafeInteger(n) || value!==key+':'+n || n<this.#low || n>this.#version)
      return {cursor,reset:true,changes:[]};
    const changes=this.#events.filter(e=>e.version>n).flatMap(e=>e.changes);
    return {cursor,reset:false,changes};
  }
}

function localArgs(name,input,options) {
  const ms=Date.now();
  const args={action:'local_call',name,input,
    clock_ms:ms,clock:new Date(ms).toISOString(),timezone:options.timezone};
  if(name==='apply'||name==='batch')Object.assign(args,{seed:seed(),identity_seed:seed()});
  return args;
}

function fileChanges(records,effects) {
  const changes=Object.create(null);
  for(const {id,path,revision} of effects) {
    const old=records.get(id);
    if(old && (!revision || old.path!==path))changes[old.path]=null;
  }
  for(const {path,document} of effects)if(document!==undefined)changes[path]=document;
  return changes;
}

export class LocalFolder {
  #engine;
  #options;
  #host;
  #state;
  #session;
  #live;
  #accepted;
  #refused;
  #records;
  #missing=new Map();
  #feed=new ChangeFeed();
  #fault;

  static async open(root,init,options) {
    const folder=new LocalFolder();
    folder.#options=options;
    folder.#engine=await loadEngine(options.backend);
    folder.#host=hostRoot(folder.#engine,root,init,options);
    try {
      folder.#state=new LocalState(folder.#host,options.stateDir);
      folder.#state.recover(folder.#host,folder.#engine,()=>folder.#observe());
      await folder.#rescan();
      return folder;
    } catch(e) {
      await folder.close();
      throw e;
    }
  }
  #limits() {
    return this.#options.constrained?{maxFiles:10000,maxBytes:16*1024*1024}:
      {maxFiles:100000,maxBytes:64*1024*1024};
  }
  #observe() {
    this.#host.check();
    const disk=observeDirectory(this.#engine,this.#host.root,this.#limits(),this.#live);
    if(!Object.hasOwn(disk.files,'mdbase.yaml'))throw conflict('mdbase.yaml');
    return disk;
  }
  async #candidate(live,previous) {
    const state={files:live.files,mtimes:observedTimes(live)};
    const options={backend:this.#options.backend,admission:'local',[initialHistory]:state};
    const session=await openSession(state.files,options);
    try {
      const file_ids=Object.create(null);
      for(const [path,source] of live.sources)file_ids[path]=localFileId(source);
      const reply=await session.send({action:'local_attach',admit:true,...previous,file_ids,
        seed:seed(),clock_ms:Date.now()});
      assertOk(reply,'local_attach');
      if(!reply.accepted) {
        await session.close();
        return {rejected:reply.diagnostics};
      }
      return {session,bindings:reply.bindings,aliases:reply.aliases,resources:reply.resources};
    } catch(e) {
      await session.close();
      throw e;
    }
  }
  async #refuse(disk,previous,diagnostics) {
    // A failed outside observation is not a request to unload the catalog
    // or unregister missing record IDs. Restore the last accepted view when
    // the rejected edit happened while the process was closed.
    if(!this.#session) {
      const saved=this.#state.restore(previous,this.#limits());
      const candidate=await this.#candidate(saved,previous);
      if(candidate.rejected)throw failure('store','Cannot read the last accepted catalog',
        'Check the files on disk and repair the catalog before reopening.');
      this.#session=candidate.session;
      this.#records=new Map(candidate.bindings.map(row=>[row.id,row]));
      this.#accepted=saved;
    }
    const files=Object.create(null);
    for(const [path,text] of Object.entries(disk.files))
      if(path.endsWith('.md') && text!==this.#accepted.files[path])files[path]=text;
    const reply=await this.#session.send({action:'local_refusals',files});
    assertOk(reply,'local_refusals');
    this.#host.check();
    this.#refused={diagnostics,rejected:reply.rejected};
    this.#live=disk;
    this.#missing.clear();
  }

  async #rescan({discard=false}={}) {
    const previous=this.#state.load();
    const disk=this.#observe();
    let view=disk;
    let candidate=await this.#candidate(view,previous);
    if(candidate.rejected) {
      if(discard) {
        await this.#session.close();
        this.#session=undefined;
      }
      return this.#refuse(disk,previous,candidate.rejected);
    }
    const missing=new Map(), now=Date.now();
    try {
      // Give an outside move time to complete. Match real arrivals first,
      // then keep the old read view only for unmatched disappearances.
      if(this.#live) {
        const seen=new Set(candidate.bindings.map(b=>b.id));
        for(const {id,path} of previous.prior) {
          if(seen.has(id)||Object.hasOwn(disk.files,path))continue;
          const waiting=this.#missing.get(path)??{until:now+moveWindow,source:this.#accepted.sources.get(path)};
          if(waiting.source && now<waiting.until)missing.set(path,waiting);
        }
        if(missing.size) {
          const held={sources:new Map(disk.sources),files:Object.assign(Object.create(null),disk.files)};
          for(const [name,{source}] of missing) {
            held.files[name]=source.text;
            held.sources.set(name,source);
          }
          await candidate.session.close();
          view=held;
          candidate=await this.#candidate(view,previous);
        }
      }
      this.#host.check();
      this.#state.sync(previous,candidate.bindings,candidate.aliases,view,candidate.resources);
      const next=new Map(candidate.bindings.map(row=>[row.id,row]));
      if(this.#records) {
        const remove=[...this.#records.keys()].filter(id=>!next.has(id));
        const put=candidate.bindings.filter(row=>{
          const old=this.#records.get(row.id);
          return row.path!==old?.path||row.revision!==old?.revision;
        });
        if(remove.length||put.length)this.#feed.append(this.#records,{remove,put});
      }
      const old=this.#session;
      this.#session=candidate.session;
      this.#records=next;
      this.#missing=missing;
      this.#live=disk;
      this.#accepted=view;
      this.#refused=undefined;
      await old?.close();
    } catch(e) {
      if(candidate.session!==this.#session)await candidate.session?.close();
      throw e;
    }
  }
  async #settle(ms) {
    const deadline=Date.now()+(Number.isSafeInteger(ms)&&ms>=0?ms:5000);
    while(this.#missing.size) {
      let next=Infinity;
      for(const {until} of this.#missing.values())next=Math.min(next,until);
      if(next>deadline)return false;
      await delay(Math.max(0,next-Date.now()));
      await this.#rescan();
    }
    return true;
  }

  async #commit(reply) {
    const {root,check}=this.#host;
    const {files,sources}=this.#live;
    const {effects,aliases}=reply;
    if(!effects.length)return;
    const changes=fileChanges(this.#records,effects);
    for(const path of Object.keys(changes)) {
      // The stable view can disagree with a newer refused or missing file.
      // Never turn the refused bytes into an implicit write precondition.
      if(this.#missing.has(path)||this.#accepted.files[path]!==files[path])throw conflict(path);
    }
    // The read budget must also accommodate the complete result on reopen.
    const {maxFiles,maxBytes}=this.#limits();
    let count=Object.keys(files).length, bytes=0;
    for(const [path,text] of Object.entries(files))bytes+=sources.get(path)?.bytes??Buffer.byteLength(text);
    for(const [path,text] of Object.entries(changes)){
      if(Object.hasOwn(files,path)){ bytes-=Buffer.byteLength(files[path]); count--; }
      if(text!==null){bytes+=Buffer.byteLength(text);count++;}
    }
    if(count>maxFiles || bytes>maxBytes)throw failure('too_large','Result exceeds the local snapshot budget',
      'Reduce the batch or the size of the collection.');
    const delta=identityDelta(effects,aliases);
    let prepared;
    check();
    commit(this.#engine,root,files,changes,()=>{
      check();
      return scanForCommit(this.#engine,root,this.#limits());
    },undefined,{
      prepared:journal=>{
        check();
        this.#state.prepare(journal,delta);
        prepared=journal.id;
      },
      beforeMarker:check,
      aborted:id=>{
        if(prepared===id)this.#state.abort(id);
      },
    });
    // A save made by another program immediately after publication must
    // remain visible as an external change on the next scan.
    const times=Object.create(null);
    for(const [path,text] of Object.entries(changes)){
      sources.delete(path);
      if(text===null)delete files[path];
      else {
        files[path]=text;
        try {
          const item=observedSource(join(root,path),maxBytes);
          if(item.text===text){
            sources.set(path,item);
            times[path]=item.modifiedMs;
          }
        } catch { /* The next rescan will re-read this path. */ }
      }
    }
    for(const record of delta.put)record.file_id=localFileId(sources.get(record.path));
    if(this.#accepted!==this.#live) {
      for(const [path,text] of Object.entries(changes)) {
        if(text===null)delete this.#accepted.files[path];
        else this.#accepted.files[path]=text;
        if(sources.has(path))this.#accepted.sources.set(path,sources.get(path));
        else this.#accepted.sources.delete(path);
      }
    }
    this.#state.finish(prepared,delta,this.#state.patch(this.#live,Object.keys(changes)));
    this.#feed.append(this.#records,delta);
    for(const id of delta.remove)this.#records.delete(id);
    for(const row of delta.put)this.#records.set(row.id,row);
    if(Object.keys(times).length){
      assertOk(await this.#session.send({action:'local_times',mtimes:times}),'local_times');
    }
  }
  async call(name,input) {
    if(this.#fault)throw this.#fault;
    this.#host.check();
    switch(name){
      case 'root':return {ok:this.#host.root};
      case 'changes':return {ok:this.#feed.since(input.cursor)};
      case 'scan_report':return {ok:{accepted:!this.#refused,diagnostics:this.#refused?.diagnostics??[],rejected:this.#refused?.rejected??[]}};
      case 'status':return {ok:{holds:0,pending:0,unresolved:0}};
      case 'holds':return {ok:[]};
      case 'resolve_hold':return missingHold(input);
      case 'rescan':
        await this.#rescan();
        return {ok:null};
      case 'settle':return {ok:await this.#settle(input.maxWaitMs)};
    }
    const reply=await this.#session.send(localArgs(name,input,this.#options));
    if(reply.error)return {error:reply.error};
    assertOk(reply,name);
    if(reply.effects) {
      try { await this.#commit(reply); }
      catch(e) {
        // Drop all drafts, including changes to unchanged dependents. If
        // rebuilding fails, no later call may see the speculative session.
        try { await this.#rescan({discard:true}); }
        catch(err) { this.#fault=err; }
        throw e;
      }
    }
    if(name==='validate' && this.#refused?.rejected.length) {
      reply.ok.push(...this.#refused.rejected);
      reply.ok.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    }
    return {ok:reply.ok};
  }
  async close() {
    try { await this.#session?.close(); }
    finally {
      try { this.#state?.close(); }
      finally { this.#host.close(); }
    }
  }
}

function missingHold({id,how,text}) {
  if(typeof id!=='string'||!/^[a-f\d]{32}$/i.test(id.replaceAll('-','')))
    return {error:{code:'invalid_input',help:'',message:'\x60id\x60 is not a hold ID'}};
  if(!['keep_mine','take_theirs','delete','keep_both'].includes(how) && !(how==='use'&&typeof text==='string'))
    return {error:{code:'invalid_input',help:'',message:'\x60how\x60 is keep_mine, take_theirs, use (with \x60text\x60), delete or keep_both'}};
  const help='Check the path (it is exact and case-sensitive) or create the record.';
  return {error:{code:'not_found',target:'?',help,message:'no record at ?. '+help}};
}
