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
import {commit,recoverOwned} from './journal.mjs';
import {parse,formatReply} from './engine.mjs';
import {StoredReplica,storedReader} from './replica-store.mjs';
import {Replica,ReplicaError,synchronize} from './replica.mjs';

const version='mdbase-blood/checkout/1';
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
const supported=new Set(['create','rename','update','delete','document','conflict_dismiss']);
function validateOps(edits){
  for(const op of edits)if(!op || !supported.has(op.op??'document'))failure('unsupported_folder_op');
}
function validateSeed(initial){
  if(initial.objects || initial.file_tombstones || initial.pinned_roles || initial.inclusion)failure('unsupported_folder_seed');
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
export function validateFolderState(engine,state){
  validateSeed(state);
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
  if(!payload||checksum!==hash(formatReply(payload))||payload.format!==version)failure('invalid_checkout');
  return {payload,checksum};
}
function scan(engine,after,before){
  const result=engine({op:'replica_scan',after,before,seed:seed(),clock_ms:Date.now()});
  if(!result.valid)throw new ReplicaError(result.error);
  return result;
}
// A scan deliberately skips symlinks and special files. A missing entry
// is evidence for deletion only when it has not become such an object.
function confirmRemoval(root,path){
  let current=root;
  for(const part of path.split('/')){
    current=join(current,part);
    const info=stat(current);
    if(!info)return;
    if(!info.isDirectory())throw unsafe(current);
  }
  throw unsafe(current);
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
  #busy=false;
  #closed=false;
  static create(engine,directory,options){
    if(!options?.device||!options?.collection)failure('invalid_request');
    return new ReplicaFolder(engine,directory,{[create]:options});
  }
  static open(engine,directory){return new ReplicaFolder(engine,directory);}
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
        const live=this.#live();
        if(init.initial!==undefined&&Object.keys(live.files).length)failure('nonempty_checkout');
        const {ids}=scan(engine,live);
        const initial=init.initial??{files:live.files,ids};
        if(init.initial!==undefined)validateFolderState(engine,initial);
        else validateSeed(initial);
        // Validate the seed and identity before publishing any checkout
        // metadata. Abandoning a bad request must leave the folder usable.
        new Replica(engine,{device:init.device,collection:init.collection,initial});
        this.#save({format:version,root:this.#root,collection:init.collection,device:init.device,
          starting:initial,disk:{...live,ids},accepted:[]});
      }else{
        const {payload,checksum}=metadata(this.#marker);
        if(payload.root!==this.#root)failure('wrong_directory');
        this.#data=payload;this.#checksum=checksum;
        if(!database&&!payload.starting)failure('missing_replica');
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
        if(!this.#held(view).length&&!view.deferred.length&&!equal(this.#data.disk.files,view.visible.files))
          failure('recovery_required');
        return;
      }
      this.#recover();
      const view=this.#peer.view();
      if(init||(!view.deferred.length&&!this.#held(view).length&&equal(this.#live().files,this.#data.disk.files)))this.#checkout();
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
    const current=observeDirectory(this.#engine,this.#root,limits);
    const file_ids=Object.fromEntries([...current.sources].map(([path,item])=>[path,localFileId(item)]));
    return {files:current.files,file_ids};
  }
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
      if(equal(disk.files,plan.next.files)&&result.status!=='interrupted'){
        this.#save({...prior,disk:{...disk,ids:plan.next.ids}});
      }else if(equal(disk.files,prior.disk.files)&&result.status!=='committed'){
        this.#save({...prior,disk:{...disk,ids:prior.disk.ids}});
      }else failure('ambiguous_checkout');
    }else if(stat(join(this.#root,transaction)))failure('foreign_journal');
    if(this.#data.capturing)this.#finishCapture();
  }
  #finishCapture(){
    const {capturing,...prior}=this.#data;
    const {key,ops,options,disk}=capturing;
    const receipt=this.#peer.submit(key,ops,options);
    if(receipt.state==='rejected'){
      this.#save(prior);
      failure('capture_rejected',{receipt});
    }
    this.#save({...prior,disk});
    return receipt;
  }
  #held(view) {
    return Object.values(view.rejections).filter(r=>r.request&&!this.#data.accepted.includes(r.mutation));
  }
  // Report the last captured copy. Never substitute subsequent unobserved
  // disk bytes, even if another editor changed a held path in the meantime.
  #recordHolds(view,held){
    const {disk}=this.#data;
    const state=view.visible;
    const at=new Map(Object.entries(state.ids).map(([id,path])=>[path,id]));
    const rows=new Map();
    for(const receipt of held){
      const mutation=receipt.request.mutation;
      for(const op of mutation.ops){
        if(!op.id)continue;
        const path=Object.hasOwn(disk.ids,op.id)?disk.ids[op.id]:op.new?.path??op.to??op.path??op.base?.path;
        if(!path||!Object.hasOwn(disk.files,path))continue;
        const record=Object.hasOwn(state.ids,op.id)?op.id:at.get(path)??op.id;
        const target=Object.hasOwn(state.ids,record)?state.ids[record]:undefined;
        const prior=rows.get(path);
        if(prior){prior.saves++;continue;}
        rows.set(path,{id:hash(formatReply([this.collection,this.device,receipt.mutation,path])),
          path,record,reason:target?'conflict':'deleted_elsewhere',saves:1,
          since:mutation.clock_ms??0,mine:disk.files[path],
          ...target&&{theirs:state.files[target]},...op.base?.document!==undefined&&{base:op.base.document}});
      }
    }
    return [...rows.values()];
  }
  #unblocked(view){
    const held=this.#held(view);
    if(held.length||view.deferred.length)failure('checkout_held',{ids:[...held,...view.deferred].map(r=>r.mutation)});
  }
  #capture(){
    this.#unblocked(this.#peer.view());
    const after=this.#live(),before=this.#data.disk;
    if(equal(before.files,after.files)){
      if(!equal(before.file_ids,after.file_ids))this.#save({...this.#data,disk:{...after,ids:before.ids}});
      return;
    }
    for(const path of Object.keys(before.files)){
      if(!Object.hasOwn(after.files,path))confirmRemoval(this.#root,path);
    }
    const {ids,ops}=scan(this.#engine,after,before);
    if(!ops.length)failure('untracked_change');
    const capturing={key:randomUUID(),ops,options:{source:'external',clock_ms:Date.now(),seed:seed()},disk:{...after,ids}};
    this.#save({...this.#data,capturing});
    return this.#finishCapture();
  }
  #checkout(){
    const view=this.#peer.view();
    this.#unblocked(view);
    const before=this.#data.disk,live=this.#live();
    if(!equal(live.files,before.files))failure('dirty_checkout');
    const {files,ids}=view.visible;
    validateSeed(view.visible);
    const delta=changes(before.files,files);
    const names=Object.keys(delta);
    if(!names.length){
      if(!equal(before.ids,ids)||!equal(live.file_ids,before.file_ids))this.#save({...this.#data,disk:{...live,ids}});
      return [];
    }
    const prior=this.#data;
    const check=()=>this.#check();
    const again=()=>scanForCommit(this.#engine,this.#root,limits);
    const hooks={
      prepared:(journal,digest)=>this.#save({...prior,writing:{journal:journal.id,digest,next:{files,ids}}}),
      beforeMarker:check,
      aborted:()=>{if(this.#data.writing)this.#save(prior);},
    };
    // The extra comparison runs after installation and before committing.
    // A catalog change must not make the projected bytes disappear.
    const verify=current=>{if(!equal(current,files))failure('unexpected_files');};
    commit(this.#engine,this.#root,live.files,delta,again,{verify},hooks);
    const disk=this.#live();
    if(!equal(disk.files,files))failure('ambiguous_checkout');
    this.#save({...prior,disk:{...disk,ids}});
    return names;
  }
  get collection(){return this.#peer.collection;}
  get device(){return this.#peer.device;}
  get initial(){this.#check();return parse(this.#peer.serialize()).initial;}
  get head(){this.#check();return this.#peer.head;}
  get pending(){this.#check();return this.#peer.pending;}
  witness(key){this.#check();return this.#peer.witness(key);}
  receipt(key){this.#check();return this.#peer.receipt(key);}
  serialize(){this.#check();return this.#peer.serialize();}
  view(){
    this.#check();
    const view=this.#peer.view();
    const dirty=Object.keys(changes(this.#data.disk.files,this.#live().files));
    const held=this.#held(view);
    return {...view,held,dirty,...held.length&&{record_holds:this.#recordHolds(view,held)}};
  }
  asCollection(){this.#check();return this.#peer.asCollection();}
  capture(){
    this.#idle();
    const receipt=this.#capture();
    this.#checkout();
    return receipt;
  }
  submit(key,edits,options){
    this.#idle();
    validateOps(Array.isArray(edits)?edits:[edits]);
    this.#capture();
    // A valid history key may still be unrepresentable on disk. Check
    // generated destinations too, before persisting any such request.
    const trial=Replica.restore(this.#engine,this.#peer.serialize());
    if(trial.submit(key,edits,options).state==='pending'){
      validateFolderState(this.#engine,trial.view().visible);
    }
    const receipt=this.#peer.submit(key,edits,options);
    this.#checkout();
    return receipt;
  }
  async sync(log,options) {
    this.#idle();
    // An interruption after pulling a competing commit can leave an edit
    // deferred until the next offer. Continue exchanging with a clean disk
    // even in that state. Never cover up a new outside edit.
    const before=this.#peer.view();
    if(before.deferred.length||this.#held(before).length){
      if(!equal(this.#data.disk.files,this.#live().files))failure('dirty_checkout');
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
          validateFolderState(this.#engine,view.confirmed);
          if(view.pending)validateFolderState(this.#engine,view.visible);
        }),
      };
      const result=await synchronize(client,log,options);
      const view=this.#peer.view();
      const held=this.#held(view);
      const written=held.length?[]:this.#checkout();
      return {...result,held,written};
    }finally{this.#busy=false;}
  }
  // The caller has reviewed every rejected edit. Their contents remain
  // available in view().rejections even after accepting the logged version.
  acceptRemote(ids) {
    this.#idle();
    const held=this.#held(this.#peer.view());
    if(!held.length || !Array.isArray(ids) || ids.length!==held.length ||
      held.some(r=>!ids.includes(r.mutation)))failure('wrong_rejections');
    if(!equal(this.#live().files,this.#data.disk.files))failure('dirty_checkout');
    this.#save({...this.#data,accepted:[...this.#data.accepted,...ids]});
    return this.#checkout();
  }
  close(){
    if(this.#closed)return;
    if(this.#busy)failure('sync_in_progress');
    this.#closed=true;
    try {this.#peer?.close();} finally {this.#lease?.close();}
  }
  [Symbol.dispose](){this.close();}
}
