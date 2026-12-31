// One instance per worker. No observer can see a staged mutation before the
// file journal and the independent identity transaction have both completed.
import {hash,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {wasmEngine} from './engine.mjs';
import {nativeEngine} from './native.mjs';
import {openNativeSession} from './native-session.mjs';
import {assertOk, folderColumns, folderBytes, initialHistory, openWasmSession} from './session.mjs';
import {observeDirectory, observedTimes, scanForCommit} from './directory.mjs';
import {observedSource, conflict, stat} from './files.mjs';
import {commit,verifyTargets} from './journal.mjs';
import {hostRoot} from './local-root.mjs';
import {failure} from './host-lock.mjs';
import {LocalInputs,sameInputs,verified,initialView,warmView} from './local-input.mjs';
import {startGuard} from './local-guard.mjs';
import {ChangeFeed} from './local-feed.mjs';
import {LocalState, identityDelta, localFileId} from './local-state.mjs';

// Use one module per folder worker. Replay and each candidate still have
// their own instance, linear memory, and independent trap lifetime.
async function folderRuntime(backend='wasm') {
  if(backend==='native')return {engine:nativeEngine(),open:openNativeSession};
  if(backend!=='wasm')throw new RangeError('Expected wasm or native');
  const module=await WebAssembly.compile(readFileSync(new URL('../build/mdbase.wasm',import.meta.url)));
  return {engine:await wasmEngine(module),open:(files,options)=>openWasmSession(module,files,options)};
}

const seed=()=>randomBytes(32).toString('hex');
const moveWindow=3000;

// Use only the names and IDs for the first, exact-path matching round.
// Blood verifies coverage after classification. Current file IDs and byte
// digests are always computed on the new observation, even on a cache hit.
function priorPaths(prior) {
  if(prior.length<128)return;
  const paths=Object.create(null);
  for(const {path,id} of prior){
    if(typeof path!=='string'||!id||Object.hasOwn(paths,path))return;
    paths[path]=id;
  }
  return paths;
}
function observedBindings(live,prior) {
  const bindings=[];
  for(const row of prior){
    const {id,path}=row,source=live.sources.get(path);
    if(!source)return;
    const file_id=localFileId(source),revision='sha256:'+hash('sha256',live.files[path]);
    bindings.push(revision===row.revision&&file_id===row.file_id?row:{id,path,file_id,revision});
  }
  return bindings;
}

function localArgs(name,input,options) {
  const ms=Date.now();
  const args={action:'local_call',name,input,
    clock_ms:ms,clock:new Date(ms).toISOString(),timezone:options.timezone};
  if(name==='apply'||name==='batch'||name==='resolve_hold')Object.assign(args,{seed:seed(),identity_seed:seed()});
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

// A hosted snapshot can serve many single-record updates. Account for
// changed paths once instead of summing the entire folder on every edit.
function adjustedBudget(view,changes,{maxFiles,maxBytes}) {
  const {files,sources}=view;
  let count=view.count,bytes=view.bytes;
  if(count===undefined||bytes===undefined){
    count=Object.keys(files).length;
    bytes=0;
    for(const [path,text] of Object.entries(files))bytes+=sources.get(path)?.bytes??Buffer.byteLength(text);
  }
  for(const [path,text] of Object.entries(changes)){
    if(Object.hasOwn(files,path)){ bytes-=Buffer.byteLength(files[path]); count--; }
    if(text!==null){ bytes+=Buffer.byteLength(text); count++; }
  }
  if(count>maxFiles || bytes>maxBytes)throw failure('too_large','Result exceeds the local snapshot budget',
    'Reduce the batch or the size of the collection.');
  return {count,bytes};
}

export class LocalFolder {
  #engine;
  #open;
  #options;
  #host;
  #state;
  #session;
  #guard;
  #live;
  #accepted;
  #refused;
  #records;
  #resources=[];
  #holds=new Map();
  #missing=new Map();
  #feed=new ChangeFeed();
  #fault;

  static async open(root,init,options) {
    if(options.threads!==undefined)
      throw failure('invalid_input','Thread budgets require the standalone host','Use backend standalone or omit threads.');
    if(options.stateJournal!==undefined&&!['wal','delete'].includes(options.stateJournal))
      throw failure('invalid_input','Unknown stateJournal setting','Use wal or delete.');
    if(options.commitMode!==undefined&&!['journal','sqlite'].includes(options.commitMode))
      throw failure('invalid_input','Unknown commitMode setting','Use journal or sqlite.');
    if(options.writeCheck!==undefined&&!['folder','events','targets'].includes(options.writeCheck))
      throw failure('invalid_input','Unknown writeCheck policy','Use folder, events or targets.');
    const folder=new LocalFolder();
    folder.#options=options;
    const runtime=await folderRuntime(options.backend);
    folder.#engine=runtime.engine;
    folder.#open=runtime.open;
    folder.#host=hostRoot(folder.#engine,root,init,options);
    try {
      folder.#state=new LocalState(folder.#host,options.stateDir);
      folder.#state.recover(folder.#host,folder.#engine,files=>folder.#observe(files));
      if(options.stateJournal!==undefined)folder.#state.selectJournal(options.stateJournal);
      if(options.commitMode==='sqlite')folder.#state.enablePublication();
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
  #observe(pending,changed,fresh=false,initial) {
    this.#host.check();
    const selection=new LocalInputs(this.#state,pending);
    const {root}=this.#host,limits=this.#limits();
    // A failed byte comparison invalidates even matching inode, size,
    // ctime and mtime. A mapped write can leave all of them untouched.
    const previous=fresh?undefined:this.#live;
    const fast=pending?undefined:previous?warmView(root,previous,limits,changed):initial??initialView(root,limits);
    const disk=fast??observeDirectory(this.#engine,root,limits,previous,selection);
    if(!Object.hasOwn(disk.files,'mdbase.yaml') && !disk.blocked.has('mdbase.yaml'))throw conflict('mdbase.yaml');
    disk.refusal=selection.refused(disk);
    return disk;
  }
  async #candidate(live,previous,frame,knownPaths) {
    const state={files:live.files,mtimes:frame?undefined:observedTimes(live),[folderColumns]:true,[folderBytes]:frame};
    const options={admission:'local',[initialHistory]:state};
    // Only precompute a candidate. The engine still checks the classified
    // record set, uniqueness and identity format before accepting any IDs.
    const paths=knownPaths??priorPaths(previous.prior);
    const session=await this.#open(state.files,options);
    try {
      let reply;
      if(paths){
        reply=await session.send({action:'local_attach',admit:true,paths,[folderColumns]:true,
          aliases:previous.aliases,previous_resources:previous.previous_resources});
      }
      if(!reply||reply.retry){
        const file_ids=Object.create(null);
        for(const [path,source] of live.sources)file_ids[path]=localFileId(source);
        reply=await session.send({action:'local_attach',admit:true,...previous,file_ids,
          seed:seed(),clock_ms:Date.now()});
      }
      assertOk(reply,'local_attach');
      if(!reply.accepted) {
        await session.close();
        return {rejected:reply.diagnostics};
      }
      const bindings=reply.rebound?observedBindings(live,previous.prior):reply.bindings;
      if(!bindings)throw new Error('Exact record binding lacks an observed source');
      const unchanged=reply.rebound&&bindings.every((row,i)=>row===previous.prior[i]);
      return {session,bindings,unchanged,aliases:reply.aliases,resources:reply.resources};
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
      this.#resources=candidate.resources;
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

  async #observeRecords(disk,changed) {
    const live=this.#live;
    if(!live || live!==this.#accepted || live.blocked.size || disk.blocked.size ||
       live.sources.size!==disk.sources.size || this.#holds.size || this.#missing.size)return false;
    // The native warm comparison has checked all names, including the
    // markers at nested collections. A full scan must compare the layout.
    if(!changed.length) {
      const names=Object.keys(disk.files);
      if(names.length!==Object.keys(live.files).length || names.some(p=>!Object.hasOwn(live.files,p)))return false;
    }
    const edits=[];
    for(const [path,source] of changed.length?changed:disk.sources) {
      const old=live.sources.get(path);
      if(!old)return false;
      if(old===source)continue;
      if(edits.length>=1000)return false;
      edits.push({path,document:source.text,mtime:source.modifiedMs,file_id:localFileId(source)});
    }
    if(!edits.length)return true;
    try {
      const response=await this.#session.send({action:'local_observe',edits});
      assertOk(response,'local_observe');
      if(!response.applied)return false;
      this.#host.check();
      const put=response.bindings;
      const changes=put.filter(b=>this.#records.get(b.id)?.revision!==b.revision);
      this.#state.finish(undefined,{put,remove:[]},this.#state.patch(disk,put.map(b=>b.path)));
      if(changes.length)this.#feed.append(this.#records,{put:changes,remove:[]});
      for(const row of put)this.#records.set(row.id,row);
      this.#guard?.advance(live,disk,edits.map(d=>d.path));
      this.#accepted=this.#live=disk;
      return true;
    } catch(e) {
      // A failed SQLite write could leave the resident session ahead of
      // the accepted view. Reopen the authoritative folder before use.
      this.#fault=e;
      throw e;
    }
  }

  async #rescan({discard=false}={}) {
    const changed=[];
    let initial,previous,knownPaths;
    if(!this.#live||discard){
      this.#host.check();
      await this.#guard?.close();
      // Recovery has finished. The worker has an exclusive writer lease,
      // so the two independent reads can run together. Always collect the
      // child, including when the identity database turns out to be bad.
      const reading=startGuard(this.#host.root,this.#limits(),this.#options.writeCheck==='events');
      try {
        previous=this.#state.load();
        knownPaths=priorPaths(previous.prior);
      }
      finally {
        initial=await reading;
        this.#guard=initial?.guard;
      }
    }
    const disk=this.#observe(undefined,changed,discard,initial?.disk);
    if(!discard && !this.#missing.size && !this.#refused &&
       ((!changed.length && sameInputs(this.#live,disk)) || await this.#observeRecords(disk,changed)))return;
    if(!initial && this.#live && this.#guard && !this.#guard.rebase(this.#live,disk)){
      await this.#guard.close();
      this.#guard=undefined;
    }
    previous??=this.#state.load();
    let {view,holds}=this.#state.heldView(disk,this.#limits());
    let candidate=disk.refusal?{rejected:disk.refusal}:
      await this.#candidate(view,previous,view===initial?.disk?initial.frame:undefined,knownPaths);
    if(holds.size && !candidate.rejected) {
      const visible=new Map(candidate.bindings.map(b=>[b.id,b.path]));
      if([...holds.values()].some(row=>visible.get(row.id)!==row.path)) {
        await candidate.session.close();
        candidate={rejected:[{code:'held_record',severity:'error',location:null,type:null,details:null,
          message:'Resolve held records before changing the folder layout.'}]};
      }
    }
    const reject=async()=>{
      if(discard) {
        await this.#session.close();
        this.#session=undefined;
      }
      await this.#refuse(disk,previous,candidate.rejected);
      this.#holds=holds;
    };
    if(candidate.rejected)return reject();
    const missing=new Map(), now=Date.now();
    try {
      // Give an outside move time to complete. Match real arrivals first,
      // then keep the old read view only for unmatched disappearances.
      if(this.#live) {
        const seen=new Set(candidate.bindings.map(b=>b.id));
        for(const {id,path} of previous.prior) {
          if(seen.has(id)||Object.hasOwn(disk.files,path)||disk.blocked.has(path))continue;
          const waiting=this.#missing.get(path)??{until:now+moveWindow,source:this.#accepted.sources.get(path)};
          if(waiting.source && now<waiting.until)missing.set(path,waiting);
        }
        if(missing.size) {
          const held={sources:new Map(view.sources),files:Object.assign(Object.create(null),view.files)};
          for(const [name,{source}] of missing) {
            held.files[name]=source.text;
            held.sources.set(name,source);
          }
          await candidate.session.close();
          view=held;
          candidate=await this.#candidate(view,previous);
          if(candidate.rejected)return reject();
        }
      }
      this.#host.check();
      this.#state.sync(previous,candidate.bindings,candidate.aliases,view,candidate.resources);
      const next=new Map(candidate.bindings.map(row=>[row.id,row]));
      if(this.#records||!candidate.unchanged){
        const before=this.#records??new Map(previous.prior.map(row=>[row.id,row]));
        const remove=[...before.keys()].filter(id=>!next.has(id));
        const put=candidate.bindings.filter(row=>{
          const old=before.get(row.id);
          return row.path!==old?.path||row.revision!==old?.revision;
        });
        if(remove.length||put.length)this.#feed.append(before,{remove,put});
      }
      const old=this.#session;
      this.#session=candidate.session;
      this.#records=next;
      this.#resources=candidate.resources;
      this.#holds=holds;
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

  // Only a single colliding save can be safely kept apart. Re-read every
  // dependency. An unrelated change, a multi-file batch, a rename or a
  // delete still requires the caller to review a fresh scan.
  async #keepBothVersions(error,reply,input) {
    if(error.code!=='concurrent_modification' || this.#refused || this.#missing.size ||
       reply.effects.length!==1 || input.ops?.length!==1 || !['update','replace'].includes(input.ops[0].op))
      return false;
    const effect=reply.effects[0],{id,path,document}=effect;
    const old=this.#records.get(id),held=this.#holds.get(id);
    if(!old || path!==old.path || error.path!==path || typeof document!=='string')return false;
    this.#host.check();
    const disk=this.#observe(undefined,undefined,true);
    if(disk.blocked.has(path))return false;
    const current=disk.files[path];
    if(!held && (typeof current!=='string'||current===this.#live.files[path]))return false;
    if(current!==undefined && stat(join(this.#host.root,path))?.nlink!==1)return false;
    for(const key of new Set([...Object.keys(this.#live.files),...Object.keys(disk.files)]))
      if(key!==path && this.#live.files[key]!==disk.files[key])return false;
    const now=Date.now();
    const view={files:Object.assign(Object.create(null),this.#accepted.files),sources:new Map(this.#accepted.sources)};
    view.files[path]=document;
    const item={text:document,modifiedMs:now,cachedId:old.file_id,bytes:Buffer.byteLength(document)};
    view.sources.set(path,item);
    let bytes=0;
    for(const text of Object.values(view.files))bytes+=Buffer.byteLength(text);
    if(bytes>this.#limits().maxBytes)return false;
    const delta=identityDelta(reply.effects);
    delta.put[0].file_id=old.file_id;
    if(!held)delta.hold={id,path,since:this.#state.holdSince(now),reason:'unknownprovenance'};
    this.#host.check();
    this.#state.finish(undefined,delta,this.#state.patch(view,[path]),{hold:held??delta.hold,text:current});
    if(delta.hold)this.#holds.set(id,delta.hold);
    this.#accepted=view;
    this.#live=disk;
    await this.#publish(delta,{[path]:now});
    return true;
  }

  async #commit(reply,resolution,input) {
    const {root,check}=this.#host;
    const {files,sources}=this.#live;
    const {effects,aliases}=reply;
    if(!effects.length&&!resolution){
      if(reply.ok?.length)this.#feed.append(this.#records,{put:[],remove:[]},reply.ok);
      return;
    }
    const changes=fileChanges(this.#records,effects);
    if(resolution) {
      const {path}=resolution;
      if(!Object.hasOwn(changes,path))changes[path]=this.#accepted.files[path];
      // Keeping the disk version may not need a journal. It still needs
      // proof that the bytes the user chose are the ones currently there.
      const current=this.#observe(undefined,undefined,true);
      if(current.files[path]!==files[path])throw conflict(path);
    }
    for(const held of this.#holds.values())
      if(Object.hasOwn(changes,held.path) && held.id!==resolution?.id)throw conflict(held.path);
    for(const path of Object.keys(changes)) {
      if(this.#live.blocked.has(path))throw conflict(path);
      // The stable view can disagree with a newer refused or missing file.
      // Never turn the refused bytes into an implicit write precondition.
      if(path!==resolution?.path && (this.#missing.has(path)||this.#accepted.files[path]!==files[path]))throw conflict(path);
    }
    // The read budget must also accommodate the complete result on reopen.
    const limits=this.#limits(),{maxBytes}=limits;
    const budget=adjustedBudget(this.#live,changes,limits);
    const accepted=this.#accepted===this.#live?budget:adjustedBudget(this.#accepted,changes,limits);
    const checkMode=this.#options.writeCheck;
    const reduced=(checkMode==='targets'||(checkMode==='events'&&this.#guard)) && !resolution && this.#live===this.#accepted &&
      !this.#refused && !this.#holds.size && !this.#missing.size && !this.#live.blocked.size &&
      input.ops?.every(op=>op.op==='update'||op.op==='replace') &&
      Object.entries(changes).every(([name,text])=>typeof text==='string' && Object.hasOwn(files,name));
    const delta=identityDelta(effects,aliases);
    if(resolution)delta.release=resolution.id;
    const [put]=delta.put;
    const single=this.#options.commitMode==='sqlite' && !resolution && !this.#holds.size &&
      !this.#missing.size && !this.#live.blocked.size && !this.#refused &&
      input.ops?.length===1 && ['update','replace'].includes(input.ops[0].op) &&
      delta.put.length===1 && !delta.remove.length && this.#records.get(put.id)?.path===put.path &&
      Object.keys(changes).length===1 && Object.hasOwn(files,put.path) &&
      typeof changes[put.path]==='string' && files[put.path]!==changes[put.path];
    let prepared,decided=false;
    check();
    const decision=single?this.#state.decision():undefined;
    await commit(this.#engine,root,files,changes,async()=>{
      check();
      if(reduced) {
        verifyTargets(root,files,[...this.#resources,...Object.keys(changes)]);
        if(checkMode==='targets')return files;
      }
      if(this.#guard){
        if(await this.#guard.check(this.#live,reduced?prepared:''))return files;
        this.#guard=undefined;
      }else if(verified(root,this.#live))return files;
      const selection=new LocalInputs(this.#state);
      const result=scanForCommit(this.#engine,root,this.#limits(),selection);
      for(const path of selection.blocked.keys())
        if(!this.#live.blocked.has(path)||Object.hasOwn(changes,path))throw conflict(path);
      return result;
    },undefined,{
      session:this.#session,
      prepared:journal=>{
        check();
        if(!decision)this.#state.prepare(journal,delta);
        prepared=journal.id;
      },
      decision,
      decide:next=>{
        // The live name is still pinned to 0.new. A subsequent outside
        // edit must never be assigned the stamp of our accepted bytes.
        const {path}=put;
        const source=observedSource(join(root,path),maxBytes);
        if(source.text!==changes[path])throw conflict(path);
        put.file_id=localFileId(source);
        const view={files:changes,sources:new Map([[path,source]])};
        check();
        this.#state.finish(undefined,delta,this.#state.patch(view,[path]),undefined,{prior:decision,next});
        decided=true;
      },
      beforeMarker:check,
      aborted:id=>{
        if(!decision&&prepared===id)this.#state.abort(id);
      },
    });
    Object.assign(this.#live,budget);
    Object.assign(this.#accepted,accepted);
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
    this.#guard?.advance(this.#live,this.#live,Object.keys(changes));
    if(!decided)this.#state.finish(prepared,delta,this.#state.patch(this.#live,Object.keys(changes)));
    if(resolution)this.#holds.delete(resolution.id);
    await this.#publish(delta,times,reply.ok??[]);
  }
  async #publish(delta,times,touched=[]) {
    if(delta.put.length||delta.remove.length||touched.length)this.#feed.append(this.#records,delta,touched);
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
      case 'scan_report': {
        const report={accepted:!this.#refused,diagnostics:this.#refused?.diagnostics??[],rejected:this.#refused?.rejected??[]};
        if(this.#live.blocked.size)
          report.skipped=[...this.#live.blocked].map(([path,reason])=>({path,reason})).sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
        return {ok:report};
      }
      case 'status':return {ok:{holds:this.#holds.size,pending:0,unresolved:0}};
      case 'holds':return {ok:[...this.#holds.values()].map(row=>({...row})).sort((a,b)=>a.id.localeCompare(b.id))};
      case 'rescan':
        await this.#rescan();
        return {ok:null};
      case 'settle':return {ok:await this.#settle(input.maxWaitMs)};
    }
    const request=localArgs(name,input,this.#options);
    let resolution;
    if(name==='resolve_hold') {
      const id=typeof input.id==='string'?input.id.toLowerCase().replaceAll('-',''):'';
      resolution=[...this.#holds.values()].find(row=>row.id.replaceAll('-','')===id);
      request.action='local_resolve';
      if(resolution)request.held={...resolution,outside:this.#live.files[resolution.path]??null};
    }
    const reply=await this.#session.send(request);
    if(reply.error)return {error:reply.error};
    assertOk(reply,name);
    if(reply.effects) {
      try {
        try { await this.#commit(reply,resolution,input); }
        catch(e) {
          if(resolution || !await this.#keepBothVersions(e,reply,input))throw e;
        }
      } catch(e) {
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
    try { await Promise.all([this.#guard?.close(),this.#session?.close()]); }
    finally {
      try { this.#state?.close(); }
      finally { this.#host.close(); }
    }
  }
}
