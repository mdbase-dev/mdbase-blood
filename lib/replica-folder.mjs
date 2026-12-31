// A checked-out replica is a private directory with a durable observation,
// one planner queue and a recoverable file journal. Never advance an
// observation just because a file has the right name or timestamp.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {lstatSync,realpathSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {acquireHost,acquireInspector,ensureDirectory,publish,unsafe} from './host-lock.mjs';
import {localFileId} from './local-state.mjs';
import {source,stat,transaction} from './files.mjs';
import {observeDirectory,scanForCommit} from './directory.mjs';
import {commit,recoverOwned,sameData} from './journal.mjs';
import {parse,formatReply} from './engine.mjs';
import {StoredReplica,storedReader} from './replica-store.mjs';
import {Replica,ReplicaError,synchronize} from './replica.mjs';
import {reviewedChoice} from './sdk/holds.mjs';
import {CheckoutAssets,changedAssets,journalData} from './replica-assets.mjs';
import {repairFiles} from './replica-repair.mjs';

// Version 2 opts in to ordinary attachments. Older hosts refuse the marker
// instead of silently dropping the tracked files.
const version='mdbase-blood/checkout/1',mixed='mdbase-blood/checkout/2';
const create=Symbol('create'),inspect=Symbol('inspect');
const maxMarker=192*1024*1024;
const limits={maxBytes:16*1024*1024,maxFiles:50000};
const seed=()=>randomBytes(32).toString('hex');
const hash=text=>createHash('sha256').update(text).digest('hex');
const failure=(code,details={})=>{throw new ReplicaError({code,...details});};
const changes=(before,after)=>{
  const out=Object.create(null);
  for (const path of new Set([...Object.keys(before),...Object.keys(after)])){
    if(!Object.hasOwn(after,path))out[path]=null;
    else if(!Object.hasOwn(before,path)||before[path]!==after[path])out[path]=after[path];
  }
  return out;
};
const equal=(a,b)=>Object.keys(changes(a,b)).length===0;
const dirtyPaths=(a,b)=>[...Object.keys(changes(a.files,b.files)),...changedAssets(a.assets,b.assets)];
const sameSources=(a,b)=>!a.assets===!b.assets&&dirtyPaths(a,b).length===0;
// The document profile has neither of the attachment fields.
const adopt=(live,{ids,object_ids})=>live.assets?{...live,ids,object_ids}:{...live,ids};
const sources=({files,assets})=>assets?{...files,...journalData(assets)}:files;
const sameFiles=(a,b)=>[...new Set([...Object.keys(a),...Object.keys(b)])].every(path=>
  Object.hasOwn(a,path)&&Object.hasOwn(b,path)&&sameData(a[path],b[path]));
const supported=new Set(['create','rename','update','delete','document','conflict_dismiss']);
const fileOps=new Set(['file_put','file_move','file_delete']);
function validateOps(edits,attachments){
  for(const op of edits){
    const name=op?.op??'document';
    if(!op||(!supported.has(name)&&!(attachments&&fileOps.has(name))))failure('unsupported_folder_op');
  }
}
function validateSeed(initial,attachments=false){
  if((!attachments&&(initial.objects || initial.file_tombstones)) || initial.pinned_roles || initial.inclusion)failure('unsupported_folder_seed');
  const paths=Object.keys(initial.files);
  let bytes=0;
  for(const path of paths){
    for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)){
      if(Object.hasOwn(initial.files,path.slice(0,i)))failure('path_obstructed');
    }
    if(typeof initial.files[path]!=='string')failure('unsupported_folder_seed');
    bytes+=Buffer.byteLength(initial.files[path]);
  }
  if(paths.length>limits.maxFiles||bytes>limits.maxBytes)failure('folder_too_large');
}
export function validateFolderState(engine,state,attachments=false){
  validateSeed(state,attachments);
  const files=state.files;
  scan(engine,{files,file_ids:Object.fromEntries(Object.keys(files).map(path=>[path,'']))});
}
function regular(file,required=false){
  const entry=stat(file);
  if(!entry&&!required)return false;
  if(!entry?.isFile() || entry.nlink!==1)throw unsafe(file);
  return true;
}
function metadata(file){
  regular(file,true);
  const text=source(file,maxMarker);
  const {checksum,payload}=parse(text);
  if(!payload||checksum!==hash(formatReply(payload))||(payload.format!==version&&payload.format!==mixed))failure('invalid_checkout');
  const attachments=payload.format===mixed;
  for(const field of ['assets','object_ids'])
    if(attachments!==(typeof payload.disk?.[field]==='object'&&payload.disk[field]!==null))failure('invalid_checkout');
  return {payload,checksum};
}
function scan(engine,after,before){
  const result=engine({op:'replica_scan',after,before,seed:seed(),clock_ms:Date.now()});
  if(!result.valid)throw new ReplicaError(result.error);
  return result;
}
// A scan deliberately skips symlinks and special files. A missing entry
// is evidence for deletion only when it has not become such an object.
function confirmRemoval(root,path,present,branches){
  let current=root,relative='';
  for(const part of path.split('/')){
    relative=relative?relative+'/'+part:part;
    current=join(current,part);
    const info=stat(current);
    if(!info)return;
    if(relative!==path&&info.isFile()&&info.nlink===1&&Object.hasOwn(present,relative))return;
    if(!info.isDirectory())throw unsafe(current);
  }
  if(!branches.has(path))throw unsafe(current);
}
function sameDirectory(a,b){return b?.isDirectory()&&a.dev===b.dev&&a.ino===b.ino;}

export class ReplicaFolder {
  #lease;
  #engine;
  #root;
  #dir;
  #inode;
  #marker;
  #checksum;
  #data;
  #peer;
  #assets;
  #busy=false;
  #closed=false;
  static create(engine,directory,options){
    if(!options?.device||!options?.collection||
      (options.attachments!==undefined&&typeof options.attachments!=='boolean'))failure('invalid_request');
    return new ReplicaFolder(engine,directory,{[create]:options});
  }
  static open(engine,directory){return new ReplicaFolder(engine,directory);}
  static repair(engine,directory,options){
    const folder=new ReplicaFolder(engine,directory,{[inspect]:true});
    try{
      if(!folder.attachments)failure('attachments_disabled');
      return repairFiles(engine,folder,folder.#root,options);
    }finally{folder.close();}
  }
  static inspect(engine,directory) {
    const folder=new ReplicaFolder(engine,directory,{[inspect]:true});
    try{
      return {collection:folder.collection,device:folder.device,view:folder.view(),archive:folder.serialize()};
    }finally{folder.close();}
  }
  constructor(engine,directory,settings={}) {
    this.#engine=engine;
    if(!lstatSync(directory).isDirectory())throw unsafe(directory);
    this.#root=realpathSync(directory);
    const init=settings[create],readOnly=settings[inspect];
    if(!init&&!stat(join(this.#root,'.mdbase','blood-replica','checkout.json')))failure('missing_checkout');
    this.#lease=readOnly?acquireInspector(this.#root):acquireHost(this.#root);
    try{
      this.#dir=join(this.#lease.dir,'blood-replica');
      this.#inode=readOnly?stat(this.#dir):ensureDirectory(this.#dir);
      if(!this.#inode?.isDirectory())throw unsafe(this.#dir);
      this.#marker=join(this.#dir,'checkout.json');
      const db=join(this.#dir,'peer.sqlite');
      const exists=regular(this.#marker),database=regular(db);
      for(const suffix of ['-journal','-wal','-shm'])regular(db+suffix);
      if(init){
        if(exists||database)failure('checkout_exists');
        if(init.attachments)this.#openAssets();
        const live=this.#live();
        if(init.initial!==undefined&&Object.keys(sources(live)).length)failure('nonempty_checkout');
        const {ids,objects,object_ids}=scan(engine,live);
        const initial=init.initial??(live.assets?{files:live.files,ids,objects}:{files:live.files,ids});
        if(init.initial!==undefined||live.assets)this.#validate(initial);
        else validateSeed(initial);
        // Validate the seed and identity before publishing any checkout
        // metadata. Abandoning a bad request must leave the folder usable.
        new Replica(engine,{device:init.device,collection:init.collection,initial});
        this.#assets?.remember(live.assets);
        this.#save({format:live.assets?mixed:version,root:this.#root,collection:init.collection,device:init.device,
          starting:initial,disk:adopt(live,{ids,object_ids}),accepted:[]});
      }else{
        const {payload,checksum}=metadata(this.#marker);
        if(payload.root!==this.#root)failure('wrong_directory');
        const {resolved,capturing}=payload;
        if((resolved!==undefined||capturing?.answer!==undefined)&&
          !engine({op:'replica_answers_valid',resolved,answer:capturing?.answer,
            key:capturing?.key,releasing:Array.isArray(capturing?.release)}).valid)failure('invalid_checkout');
        this.#data=payload;this.#checksum=checksum;
        if(!database&&!payload.starting)failure('missing_replica');
        if(payload.format===mixed)this.#openAssets(readOnly);
      }
      const {device,collection,starting}=this.#data;
      if(readOnly&&(starting||this.#data.writing||this.#data.capturing))failure('recovery_required');
      this.#peer=readOnly?storedReader(engine,db,{device,collection})
        :starting?new StoredReplica(engine,db,{device,collection,initial:starting})
        :StoredReplica.open(engine,db,{device,collection});
      if(starting){
        const {starting:_,...ready}=this.#data;
        this.#save({...ready,origin:this.#peer.head.hash});
      }
      const saved=parse(this.#peer.serialize());
      if(this.#data.origin!==(saved.entries[0]?.previous.hash??this.#peer.head.hash))failure('wrong_initial');
      const {at}=this.#data;
      if(at && (at.generation>this.#peer.generation || at.seq>this.#peer.head.seq ||
        at.hash!==(at.seq===0?this.#data.origin:saved.entries[at.seq-1]?.hash)))failure('stale_database');
      if(readOnly){
        if(stat(join(this.#root,transaction)))failure('foreign_journal');
        const view=this.#peer.view();
        if(!this.#held(view).length&&!view.deferred.length){
          const next=this.#project(view.visible);
          if(!sameSources(this.#data.disk,next)&&!this.#missing(next).length)failure('recovery_required');
        }
        return;
      }
      this.#recover();
      const view=this.#peer.view();
      if(init||(!view.deferred.length&&!this.#held(view).length&&sameSources(this.#live(),this.#data.disk)))this.#checkout();
    }catch(error){
      this.close();
      throw error;
    }
  }
  #check(){
    if(this.#closed)failure('closed_store');
    this.#lease.check();
    if(!sameDirectory(this.#inode,stat(this.#dir)))throw unsafe(this.#dir);
  }
  #idle(){
    this.#check();
    if(this.#busy)failure('sync_in_progress');
    this.#recover();
  }
  #live(){
    this.#check();
    const before=this.#assets&&lstatSync(this.#root,{bigint:true}).ctimeNs;
    const current=observeDirectory(this.#engine,this.#root,limits);
    const file_ids=Object.fromEntries([...current.sources].map(([path,item])=>[path,localFileId(item)]));
    if(!this.#assets)return {files:current.files,file_ids};
    const binary=this.#assets.observe(current.files);
    if(before!==lstatSync(this.#root,{bigint:true}).ctimeNs)throw Error('Snapshot overlapped another change, retry');
    return {files:current.files,file_ids:{...file_ids,...binary.file_ids},assets:binary.assets};
  }
  #openAssets(readOnly=false){
    this.#assets=new CheckoutAssets(this.#engine,this.#root,join(this.#dir,'files.sqlite'),{readOnly});
  }
  #project(state){
    const {files,ids}=state;
    return this.#assets?{files,ids,...this.#assets.project(state)}:{files,ids};
  }
  #validate(state){
    validateFolderState(this.#engine,state,!!this.#assets);
    this.#assets?.project(state);
  }
  #missing(next){return this.#assets?this.#assets.missing(next.assets):[];}
  #save(payload){
    this.#check();
    if(this.#checksum===undefined?stat(this.#marker):metadata(this.#marker).checksum!==this.#checksum)failure('checkout_changed');
    if(this.#peer)payload={...payload,at:{generation:this.#peer.generation,...this.#peer.head}};
    const checksum=hash(formatReply(payload));
    const bytes=formatReply({payload,checksum});
    if(Buffer.byteLength(bytes)>maxMarker)failure('folder_too_large');
    publish(this.#dir,bytes,temp=>{renameSync(temp,this.#marker);return true;});
    this.#data=payload;
    this.#checksum=checksum;
  }
  #recover(){
    const plan=this.#data.writing;
    if(plan){
      const {writing:_,...prior}=this.#data;
      // Only finish or undo our own journal, never another local host's.
      const result=recoverOwned(this.#engine,this.#root,{apply:true,expectedId:plan.journal,expectedDigest:plan.digest,check:()=>this.#check()});
      const disk=this.#live();
      // A move can leave every hash unchanged. Before publication (or
      // after rollback) the original inodes still carry the old modes.
      const uninstalled=result.status==='clean'&&sameSources(disk,prior.disk)&&equal(disk.file_ids,prior.disk.file_ids);
      if(!uninstalled&&sameSources(disk,plan.next)&&result.status!=='interrupted'){
        this.#save({...prior,disk:adopt(disk,plan.next)});
      }else if(sameSources(disk,prior.disk)&&result.status!=='committed'){
        this.#save({...prior,disk:adopt(disk,prior.disk)});
      }else failure('ambiguous_checkout');
    }else if(stat(join(this.#root,transaction)))failure('foreign_journal');
    if(this.#data.capturing)this.#finishCapture();
  }
  #finishCapture(){
    const {capturing,...prior}=this.#data;
    const {key,ops,options,disk,release}=capturing;
    const retainCapture=!release&&options.source==='external';
    const receipt=this.#peer.submit(key,ops,{...options,retainCapture});
    if(receipt.mutation!==key||!['rejected','pending','confirmed'].includes(receipt.state))failure('invalid_receipt');
    if(receipt.state==='rejected'){
      if(retainCapture&&this.#peer.view().rejections[key]?.request){
        this.#save({...prior,disk});
        return receipt;
      }
      this.#save(prior);
      failure('capture_rejected',{receipt});
    }
    // The release belongs to this exact captured request. Replaying it
    // after a lost SQLite reply returns the same durable receipt.
    if(release){
      prior.accepted=[...prior.accepted,...release];
      if(capturing.answer)prior.resolved=[...prior.resolved??[],{...capturing.answer,submitted:true}];
    }
    this.#save({...prior,disk});
    return receipt;
  }
  #held(view) {
    return Object.values(view.rejections).filter(r=>r.request&&!this.#data.accepted.includes(r.mutation));
  }
  #review(view,held,parameters={}) {
    const {collection,device,disk}=this.#data;
    const result=this.#engine({op:'replica_review',collection,device,disk,
      visible:view.visible,held,...parameters});
    if(!result.valid)throw new ReplicaError(result.error);
    return result;
  }
  #unblocked(view){
    const held=this.#held(view);
    if(held.length||view.deferred.length)failure('checkout_held',{ids:[...held,...view.deferred].map(r=>r.mutation)});
  }
  #capture(view=this.#peer.view()){
    this.#unblocked(view);
    const after=this.#live(),before=this.#data.disk;
    if(sameSources(before,after)){
      if(!equal(before.file_ids,after.file_ids))this.#save({...this.#data,disk:adopt(after,before)});
      return;
    }
    const present=sources(after),branches=new Set();
    for(const path of Object.keys(present)){
      for(let i=path.indexOf('/');i!==-1;i=path.indexOf('/',i+1))branches.add(path.slice(0,i));
    }
    for(const path of Object.keys(sources(before))){
      if(!Object.hasOwn(present,path))confirmRemoval(this.#root,path,present,branches);
    }
    const {ids,object_ids,ops}=scan(this.#engine,after,before);
    if(!ops.length)failure('untracked_change');
    this.#assets?.remember(after.assets,before.assets);
    const capturing={key:randomUUID(),ops,options:{source:'external',clock_ms:Date.now(),seed:seed()},disk:adopt(after,{ids,object_ids})};
    this.#save({...this.#data,capturing});
    return this.#finishCapture();
  }
  // An attachment can be known before its bytes arrive. Installing the rest
  // would leave notes pointing at files that aren't there, so keep the whole
  // previous snapshot. A sync must report the gap, a local edit need not.
  #checkout(complete=false){
    const view=this.#peer.view();
    this.#unblocked(view);
    const before=this.#data.disk,live=this.#live();
    if(!sameSources(live,before))failure('dirty_checkout');
    validateSeed(view.visible,!!this.#assets);
    const next=this.#project(view.visible);
    const absent=this.#missing(next);
    if(absent.length){
      if(complete)failure('file_missing',{paths:absent});
      return [];
    }
    const delta=changes(before.files,next.files);
    const binary=new Set(changedAssets(before.assets,next.assets));
    const arrivals=new Map();
    for(const field of ['ids','object_ids']){
      const old=before[field]??{};
      for(const [id,path] of Object.entries(next[field]??{})){
        const from=Object.hasOwn(old,id)?old[id]:undefined;
        if(from===path)continue;
        arrivals.set(path,from);
        if(field==='ids')delta[path]=next.files[path];
        else binary.add(path);
      }
    }
    const names=[...Object.keys(delta),...binary];
    if(!names.length){
      if(!equal(before.ids,next.ids)||!equal(before.object_ids??{},next.object_ids??{})||
        !equal(live.file_ids,before.file_ids))this.#save({...this.#data,disk:adopt(live,next)});
      return [];
    }
    const prior=this.#data;
    const check=()=>this.#check();
    for(const path of binary){
      const row=Object.hasOwn(next.assets,path)?next.assets[path]:undefined;
      delta[path]=row?this.#assets.read(row):null;
    }
    const target=sources(next);
    let checked=false,links;
    // The first scan precedes installation. After it, our own new files
    // still share an inode with the journal until the commit is retired.
    const again=()=>{
      const files=scanForCommit(this.#engine,this.#root,limits);
      if(!this.#assets)return files;
      const installed=checked?links:undefined;
      checked=true;
      return sources({files,...this.#assets.observe(files,{installed})});
    };
    const hooks={
      prepared:(journal,digest)=>{
        links=new Map(journal.entries.filter(e=>e.next).map(e=>[e.name,join(this.#root,transaction,e.index+'.new')]));
        this.#save({...prior,writing:{journal:journal.id,digest,next}});
      },
      arrivals,
      beforeMarker:check,
      aborted:()=>{if(this.#data.writing)this.#save(prior);},
    };
    // The extra comparison runs after installation and before committing.
    // A catalog change must not make the projected bytes disappear.
    const verify=current=>{if(!sameFiles(current,target))failure('unexpected_files');};
    commit(this.#engine,this.#root,sources(live),delta,again,{verify},hooks);
    const disk=this.#live();
    if(!sameSources(disk,next))failure('ambiguous_checkout');
    this.#save({...prior,disk:adopt(disk,next)});
    return names;
  }
  get collection(){return this.#peer.collection;}
  get device(){return this.#peer.device;}
  get attachments(){return !!this.#assets;}
  get initial(){this.#check();return parse(this.#peer.serialize()).initial;}
  get head(){this.#check();return this.#peer.head;}
  get pending(){this.#check();return this.#peer.pending;}
  witness(key){this.#check();return this.#peer.witness(key);}
  receipt(key){this.#check();return this.#peer.receipt(key);}
  serialize(){this.#check();return this.#peer.serialize();}
  // Rejected and replaced versions stay in the private store for review.
  attachment(revision){this.#check();return this.#assets?.get(revision);}
  view(){
    this.#check();
    const view=this.#peer.view();
    if(this.#assets){
      const next=this.#project(view.visible),missing=this.#missing(next);
      const missing_files=missing.map(path=>({path,...next.assets[path]}));
      Object.assign(view,{attachments:true,missing,missing_files});
    }
    const dirty=dirtyPaths(this.#data.disk,this.#live());
    const held=this.#held(view);
    if(!held.length)return {...view,held,dirty};
    const {record_holds,file_holds,complete}=this.#review(view,held);
    return {...view,held,dirty,record_holds,...(file_holds?{file_holds}:{}),reviewable:complete&&!view.deferred.length};
  }
  asCollection(){this.#check();return this.#peer.asCollection();}
  capture(){
    this.#idle();
    const receipt=this.#capture();
    if(receipt?.state!=='rejected')this.#checkout();
    return receipt;
  }
  submit(key,edits,options){
    this.#idle();
    if(this.#data.resolved?.some(row=>row.key===key))failure('mutation_reused');
    // The device decides whether an existing ID belongs to it. Don't
    // capture later editor work or discard a hold to look up a receipt.
    const view=this.#peer.view();
    if(Object.hasOwn(view.receipts,key))return this.#peer.submit(key,edits,options);
    const ops=Array.isArray(edits)?edits:[edits];
    validateOps(ops,!!this.#assets);
    for(const op of ops){
      if(op.op!=='file_put')continue;
      const data=op.content;
      if(data?.kind!=='blob'||typeof data.revision!=='string'||!Number.isSafeInteger(data.size)||data.size<0)
        failure('invalid_request');
      this.#assets.read(data);
    }
    if(this.#capture(view)?.state==='rejected')failure('checkout_held');
    // A valid history key may still be unrepresentable on disk. Check
    // generated destinations too, before persisting any such request.
    const trial=Replica.restore(this.#engine,this.#peer.serialize());
    if(trial.submit(key,edits,options).state==='pending'){
      const {visible}=trial.view();
      this.#validate(visible);
    }
    const receipt=this.#peer.submit(key,edits,options);
    this.#checkout();
    return receipt;
  }
  // Whoever starts a shared log owns the files in its initial state. Call
  // this before anyone joins, since a sync only publishes newer entries.
  async publishInitial(sharedFiles,{signal}={}){
    this.#idle();
    if(!this.#assets)failure('invalid_request');
    this.#busy=true;
    try{return await this.#assets.publish(this.initial.objects,sharedFiles,signal);}
    finally{this.#busy=false;}
  }
  async sync(log,{sharedFiles,...options}={}) {
    this.#idle();
    if(sharedFiles!==undefined&&!this.#assets)failure('invalid_request');
    const transfer=this.#assets?.transfer(sharedFiles,log,options.signal,this.#peer);
    // An interruption after pulling a competing commit can leave an edit
    // deferred until the next offer. Continue exchanging with a clean disk
    // even in that state. Never cover up a new outside edit.
    const before=this.#peer.view();
    if(before.deferred.length||this.#held(before).length){
      if(!sameSources(this.#data.disk,this.#live()))failure('dirty_checkout');
    }else this.#capture();
    this.#busy=true;
    try{
      const peer=this.#peer;
      // Reconcile into a detached candidate under the same optimistic
      // version guard as the actual write. A bad page must never advance
      // the durable cursor to a state this checkout cannot reopen.
      const client={
        get head(){return peer.head;},
        get pending(){return peer.pending;},
        offer:opts=>peer.offer(opts),
        receive:packet=>peer.receiveChecked(packet,view=>{
          this.#validate(view.confirmed);
          if(view.pending)this.#validate(view.visible);
        }),
      };
      const result=await synchronize(client,transfer?.log??log,options);
      const view=this.#peer.view();
      // An earlier attempt may have stopped after advancing the head. Check
      // the logged files every time, even when no new entries were read.
      if(transfer)result.files=await transfer.fetch(view.confirmed.objects);
      const held=this.#held(view);
      const written=held.length?[]:this.#checkout(true);
      return {...result,held,written};
    }finally{this.#busy=false;}
  }
  // Resolve the complete reviewed set at once. Retire the old decisions
  // only after a replacement edit has its own durable receipt. The same
  // capture and checkout markers can be recovered by the native host.
  resolveHolds(id,choices){return this.#resolveHolds(id,choices);}
  [reviewedChoice](token,id,choices){
    // The SDK's guarded choice transmits a hash of its display row, not
    // the original checkout decision. Keep the generated mutation UUID.
    this.#idle();
    const answer=this.#data.resolved?.find(row=>row.sdk===token);
    if(answer){
      if(!answer.submitted)return {};
      const receipt=this.#peer.receipt(answer.key);
      if(receipt?.mutation!==answer.key)failure('invalid_receipt');
      return {receipt};
    }
    if(id!==undefined)return this.#resolveHolds(id,choices,token);
  }
  #resolveHolds(id,choices,token){
    this.#idle();
    const view=this.#peer.view();
    if(typeof id!=='string'||!Array.isArray(choices))failure('invalid_request');
    const check=this.#engine({op:'replica_resolution',id,choices,resolved:this.#data.resolved,
      receipt:Object.hasOwn(view.receipts,id)?view.receipts[id]:undefined});
    if(!check.valid)throw new ReplicaError(check.error);
    if(check.replayed)return {replayed:true,...(check.receipt?{receipt:check.receipt}:{}),written:[]};
    const {answer}=check;
    if(token)answer.sdk=token;
    if(view.deferred.length)failure('checkout_held');
    const held=this.#held(view);
    const options={source:'api',clock_ms:Date.now(),seed:seed()};
    const {ops,release}=this.#review(view,held,{choices,...options});
    if(!sameSources(this.#live(),this.#data.disk))failure('dirty_checkout');
    if(!ops.length)return {written:this.#acceptRemote(release,answer)};
    // Check the whole destination before leaving a replayable intent.
    // A collision or invalid merged note must leave every choice open.
    const trial=Replica.restore(this.#engine,this.#peer.serialize());
    const proposed=trial.submit(id,ops,options);
    if(proposed.state!=='pending')failure('capture_rejected',{receipt:proposed});
    this.#validate(trial.view().visible);
    this.#assets?.remember(this.#data.disk.assets);
    const capturing={key:id,ops,options,disk:this.#data.disk,release,answer};
    this.#save({...this.#data,capturing});
    const receipt=this.#finishCapture();
    return {receipt,written:this.#checkout()};
  }
  // The caller has reviewed every rejected edit. Their contents remain
  // available in view().rejections even after accepting the logged version.
  acceptRemote(ids) {return this.#acceptRemote(ids);}
  #acceptRemote(ids,answer) {
    this.#idle();
    const held=this.#held(this.#peer.view());
    if(!held.length || !Array.isArray(ids) || ids.length!==held.length ||
      held.some(r=>!ids.includes(r.mutation)))failure('wrong_rejections');
    if(!sameSources(this.#live(),this.#data.disk))failure('dirty_checkout');
    const next={...this.#data,accepted:[...this.#data.accepted,...ids]};
    if(answer)next.resolved=[...next.resolved??[],{...answer,submitted:false}];
    this.#save(next);
    return this.#checkout();
  }
  close(){
    if(this.#closed)return;
    if(this.#busy)failure('sync_in_progress');
    this.#closed=true;
    try {this.#peer?.close();} finally {
      try {this.#assets?.close();} finally {this.#lease?.close();}
    }
  }
  [Symbol.dispose](){this.close();}
}
