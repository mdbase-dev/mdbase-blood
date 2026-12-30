// The head and one journal row are published by a single storage
// transaction. Never await WASM or Web Crypto inside that transaction.
// A complete, portable Blood archive starts each group of 64 revisions.
import {BrowserStoreError, openDatabase, savedName} from './browser-idb.mjs';
import {wasmReplicas} from './replica-session.mjs';
import {ReplicaError,synchronize} from './replica.mjs';
import {parse,stringify,formatReply} from './engine.mjs';
import {queryPages} from './collection.mjs';

const encoder=new TextEncoder();
const group=64;
const frame='mdbase-blood/replica-journal/1';
const closed=()=>new BrowserStoreError('closed','This replica is closed.');
const stale=()=>new BrowserStoreError('concurrent_modification','This copy changed elsewhere. Save your draft before reopening it.');
const damaged=cause=>Object.assign(new BrowserStoreError('damaged','The saved replica failed replay. Keep the original database.'),{cause});
function ensure(check){if(!check)throw damaged();}
function checkVersion(head,v){
  if(typeof v==='bigint')v=Number(v);
  if(v!==undefined&&v!==head.version)throw new ReplicaError({code:'concurrent_modification'});
}
function identify(peer){
  return {collection:peer.collection,device:peer.device,seq:peer.head.seq,hash:peer.head.hash,pending:peer.pending};
}
function length(rows){return rows.reduce((sum,r)=>sum+encoder.encode(r.text).length,0);}
async function chain(head,before,row,reply){
  const data=JSON.stringify([frame,head.id,head.name,head.kind,before,row.n,row.method,row.text,formatReply(reply)]);
  const hash=await crypto.subtle.digest('SHA-256',encoder.encode(data));
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}
function operation(peer,method,text){
  const {args}=parse(text);
  // Do not expose arbitrary methods of a restored handle to stored input.
  switch(method){
    case 'append':return peer.append(args[0]);
    case 'receive':return peer.receive(args[0]);
    case 'offer':return peer.offer({limit:args[0]?.limit});
    case 'submit':return peer.submit(args[0],args[1],args[2]);
    default:throw damaged();
  }
}
async function openExact(factory,name,saved){
  let peer;
  try{
    const {head,rows}=saved;
    ensure(head.name===name && (head.kind==='log'||head.kind==='peer') && typeof head.id==='string' && head.id);
    ensure(Number.isSafeInteger(head.version)&&head.version>=1&&Number.isSafeInteger(head.base)&&head.base>=1);
    ensure(head.count===rows.length&&rows.length>0&&rows.length<=group&&head.version===head.base+rows.length-1);
    rows.sort((a,b)=>a.n-b.n);
    let checksum='';
    for(const [i,row] of rows.entries()){
      ensure(row.id===head.id&&row.n===head.base+i&&row.path===String(row.n)&&typeof row.text==='string');
      if(!i){
        ensure(row.method==='archive');
        const open=head.kind==='peer'?factory.openReplica:factory.openReplicaLog;
        peer=await open({archive:row.text});
        checksum=await chain(head,checksum,row,identify(peer));
      } else {
        const result=await operation(peer,row.method,row.text);
        ensure(peer.version===i);
        checksum=await chain(head,checksum,row,result);
      }
    }
    ensure(checksum===head.checksum&&head.bytes===length(rows));
    for(const [key,value] of Object.entries(identify(peer)))ensure(head[key]===value);
    return peer;
  }catch(e){
    await peer?.close();
    if(e instanceof BrowserStoreError)throw e;
    throw damaged(e);
  }
}

async function publish(adapter,saved,peer,method,text,reply){
  const previous=saved.head;
  const n=previous.version+1;
  if(!Number.isSafeInteger(n))throw new RangeError('Version exhausted');
  const rotate=method==='archive'||saved.rows.length===0||saved.rows.length>=group;
  if(rotate){
    method='archive';
    text=await peer.serialize();
    reply=identify(peer);
  }
  const row={id:previous.id,path:String(n),n,method,text};
  const head={...previous,...identify(peer),version:n,base:rotate?n:previous.base,
    updated:Date.now(),bytes:(rotate?0:previous.bytes)+length([row]),count:rotate?1:saved.rows.length+1};
  head.checksum=await chain(head,rotate?'':previous.checksum,row,reply);
  const rows=rotate?[row]:[...saved.rows,row];
  const remove=rotate?saved.rows.map(r=>r.path):[];
  await adapter.publish(previous.version?previous:undefined,head,[row],remove);
  return {head,rows};
}

const read=Symbol('read'),write=Symbol('write'),extend=Symbol('extend');
class SavedEndpoint {
  #adapter;
  #factory;
  #live;
  #saved;
  #queue=Promise.resolve();
  #closing;
  #fault;

  constructor(adapter,factory,live,saved) {
    this.#adapter=adapter;
    this.#factory=factory;
    this.#live=live;
    this.#saved=saved;
  }
  get info(){return {...this.#saved.head};}
  get collection(){return this.#saved.head.collection;}
  get device(){return this.#saved.head.device;}
  get version(){return this.#saved.head.version;}
  get pending(){return this.#saved.head.pending;}
  get head(){const {seq,hash}=this.#saved.head;return {seq,hash};}

  #run(fn) {
    if(this.#closing)return Promise.reject(closed());
    const task=this.#queue.then(()=>{if(this.#fault)throw this.#fault;return fn();});
    this.#queue=task.catch(()=>{});
    return task;
  }
  async #rollback(){
    try{
      await this.#live.close();
      this.#live=await openExact(this.#factory,this.#saved.head.name,this.#saved);
    }catch(e){this.#fault=e;throw e;}
  }
  async [write](method,args,ifVersion){
    // Encode once before waiting in the caller's queue. Replay uses the
    // exact same command, including wide integers and the chosen clock.
    const text=stringify({op:'replica',args});
    return this.#run(async()=>{
      checkVersion(this.#saved.head,ifVersion);
      const v=this.#live.version;
      try{
        const answer=await operation(this.#live,method,text);
        if(this.#live.version!==v) {
          ensure(this.#live.version===v+1);
          this.#saved=await publish(this.#adapter,this.#saved,this.#live,method,text,answer);
        }
        return answer;
      }catch(e){
        // Failure may come from a committed engine command or from the
        // storage write. Never hand a speculative working copy to a reader.
        if(this.#live.version!==v || !(e instanceof ReplicaError))await this.#rollback();
        throw e;
      }
    });
  }
  [extend](archive,ifVersion){
    if(typeof archive!=='string')return Promise.reject(TypeError('Expected a serialized log'));
    return this.#run(async()=>{
      checkVersion(this.#saved.head,ifVersion);
      const next=await this.#factory.openReplicaLog({archive});
      try{
        if(next.collection!==this.collection)throw new ReplicaError({code:'wrong_collection'});
        // Replay the whole candidate first. A read at our current head
        // checks the predecessor even for an empty or a multi-page suffix.
        await next.read(this.head,{limit:1});
        const added=next.head.seq-this.head.seq;
        if(!added)return {added,head:this.head};
        const saved=await publish(this.#adapter,this.#saved,next,'archive');
        const old=this.#live;
        this.#live=next;
        this.#saved=saved;
        await old.close();
        return {added,head:this.head};
      }finally{if(next!==this.#live)await next.close();}
    });
  }
  [read](method,...args){
    const input=structuredClone(args);
    return this.#run(()=>this.#live[method](...input));
  }
  refresh(){
    return this.#run(async()=>{
      const current=this.#saved.head;
      const saved=await this.#adapter.load(current.name);
      if(saved.head.id!==current.id)throw stale();
      if(saved.head.version<current.version)throw damaged();
      if(saved.head.version===current.version){
        ensure(saved.head.checksum===current.checksum);
        return false;
      }
      const next=await openExact(this.#factory,current.name,saved);
      const old=this.#live;
      this.#live=next;
      this.#saved=saved;
      await old.close();
      return true;
    });
  }
  serialize({ifVersion}={}){
    return this.#run(()=>{
      checkVersion(this.#saved.head,ifVersion);
      return this.#live.serialize();
    });
  }
  plan(operations,{ifVersion}={}){
    const input=structuredClone(operations);
    return this.#run(async()=>{
      if(ifVersion!==undefined&&Number(ifVersion)!==this.version)
        return {valid:false,version:this.version,error:{code:'concurrent_modification'}};
      return {...await this.#live.plan(input),version:this.version};
    });
  }
  view(){return this[read]('view');}
  holder(id,options){return this[read]('holder',id,options);}
  deleted(id,options){return this[read]('deleted',id,options);}
  lookup(path,options){return this[read]('lookup',path,options);}
  witness(id){return this[read]('witness',id);}
  receipt(id){return this[read]('receipt',id);}
  record(path){return this[read]('record',path);}
  query(options){return this[read]('query',options);}
  page(options,after){return this[read]('page',options,after);}
  pages(options={}){return queryPages(this,options);}
  executeBase(path,options){return this[read]('executeBase',path,options);}
  close(){return this.#closing??=this.#queue.then(()=>this.#live.close());}
  async [Symbol.asyncDispose](){await this.close();}
}
class SavedLog extends SavedEndpoint {
  extend(archive,{ifVersion}={}){return this[extend](archive,ifVersion);}
  append(packet,{ifVersion}={}){return this[write]('append',[packet],ifVersion);}
  read(after,options){return this[read]('read',after,options);}
}
class SavedPeer extends SavedEndpoint {
  submit(id,ops,{ifVersion,...opts}={}){return this[write]('submit',[id,ops,opts],ifVersion);}
  offer({limit,ifVersion}={}){return this[write]('offer',[{limit}],ifVersion);}
  receive(packet,{ifVersion}={}){return this[write]('receive',[packet],ifVersion);}
  sync(log,options){return synchronize(this,log,options);}
}

export function hostedReplicas(factory,adapter) {
  let stopped=false;
  function check(){if(stopped)throw closed();}
  function wrap(live,saved){
    const Type=saved.head.kind==='peer'?SavedPeer:SavedLog;
    return new Type(adapter,factory,live,saved);
  }
  async function create(kind,label,options){
    check();
    const name=savedName(label);
    const open=kind==='peer'?factory.openReplica:factory.openReplicaLog;
    const live=await open(structuredClone(options));
    try{
      const head={name,id:crypto.randomUUID(),kind,version:0,created:Date.now()};
      const saved=await publish(adapter,{head,rows:[]},live);
      return wrap(live,saved);
    }catch(e){await live.close();throw e;}
  }
  async function resume(kind,label){
    check();
    const name=savedName(label);
    const saved=await adapter.load(name);
    if(saved.head.kind!==kind)throw new ReplicaError({code:'wrong_endpoint'});
    const live=await openExact(factory,name,saved);
    return wrap(live,saved);
  }
  function guard(info){
    const {id,version}=info??{};
    if(!id||!Number.isSafeInteger(version)||version<1)throw TypeError('Expected a saved replica and version');
    return {name:savedName(info.name),id,version};
  }
  return {
    async list(){
      check();
      return (await adapter.list()).sort((a,b)=>b.updated-a.updated||(a.name<b.name?-1:a.name>b.name?1:0));
    },
    create(name,options){return create('peer',name,options);},
    createLog(name,options){return create('log',name,options);},
    open(name){return resume('peer',name);},
    openLog(name){return resume('log',name);},
    async remove(info){check();await adapter.remove(guard(info));},
    async removeMany(infos){
      check();
      const expected=infos.map(guard);
      if(new Set(expected.map(e=>e.name)).size!==expected.length)throw TypeError('Duplicate replica name');
      await adapter.removeMany(expected);
    },
    close(){if(!stopped){stopped=true;adapter.close();}},
  };
}
export async function openBrowserReplicas(bytes,{database='offline'}={}) {
  if(!globalThis.crypto?.subtle||!globalThis.crypto?.randomUUID)
    throw new BrowserStoreError('unavailable','Saved replicas require a secure browser context.');
  const factory=await wasmReplicas(bytes);
  return hostedReplicas(factory,await openDatabase(database,'mdbase-blood-replicas'));
}
