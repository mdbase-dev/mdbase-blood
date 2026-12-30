// IndexedDB owns durability. Blood owns every collection decision.
// A session publishes its new head only after storage confirms a commit.
import {Session, wasmSessions} from './session.mjs';
import {BrowserStoreError, openDatabase} from './browser-idb.mjs';


const encoder=new TextEncoder();
const damage=()=>new BrowserStoreError('damaged','Saved files do not match their catalog. Keep a backup before repairing the database.');
const closed=()=>new BrowserStoreError('closed','The saved collection is closed.');
const nameOf=value=>{
  if(typeof value!=='string'||!value.trim()||value.length>120||!value.isWellFormed()||/[\0-\x1f\x7f]/.test(value))
    throw TypeError('Enter a name of 1 to 120 characters.');
  return value.trim();
};
const countBytes=(path,text)=>encoder.encode(path).length+encoder.encode(text).length;

function checkFiles(input,files) {
  const paths=Object.keys(input);
  if(paths.length!==Object.keys(files).length || paths.some(k=>!Object.hasOwn(files,k)||files[k]!==input[k]))
    throw new BrowserStoreError('invalid_files','Some paths could not be reopened exactly. Check the file map and collection boundaries.');
}

function restored({head,rows}) {
  if(!Number.isSafeInteger(head.version)||head.version<1||rows.length!==head.count||!head.id)throw damage();
  const files=Object.create(null),mtimes=Object.create(null);
  let bytes=0;
  // Inventory order is observable in an unsorted query. IndexedDB orders
  // by path, so each row carries its original position as well.
  rows.sort((a,b)=>a.position-b.position);
  for(const [i,row] of rows.entries()){
    if(row.id!==head.id||row.position!==i||typeof row.path!=='string'||typeof row.text!=='string'||
        Object.hasOwn(files,row.path))throw damage();
    bytes+=countBytes(row.path,row.text);
    files[row.path]=row.text;
    if(row.time!==undefined)mtimes[row.path]=row.time;
  }
  if(bytes!==head.bytes)throw damage();
  return {head,files,mtimes};
}

function diff(prior,snapshot,name) {
  const rows=[],removed=[];
  const {files,mtimes}=snapshot;
  const expected=prior?.head;
  const id=expected?.id??crypto.randomUUID();
  const before=prior?.files??Object.create(null);
  const was=Object.keys(before);
  let bytes=expected?.bytes??0;
  const paths=Object.keys(files);
  for(const path of was) {
    if(!Object.hasOwn(files,path)) {
      removed.push(path);
      bytes-=countBytes(path,before[path]);
    }
  }
  for(const [position,path] of paths.entries()) {
    const text=files[path],time=Object.hasOwn(mtimes,path)?mtimes[path]:undefined;
    const sameText=Object.hasOwn(before,path)&&text===before[path];
    if(!sameText) {
      if(Object.hasOwn(before,path))bytes-=countBytes(path,before[path]);
      bytes+=countBytes(path,text);
    }
    if(sameText && was[position]===path && time===(Object.hasOwn(prior.mtimes,path)?prior.mtimes[path]:undefined))continue;
    rows.push({id,position,path,text,time});
  }
  const version=(expected?.version??0)+1;
  if(!Number.isSafeInteger(version))throw new RangeError('Version exhausted');
  const now=Date.now();
  const head={name,id,version,count:paths.length,bytes,created:expected?.created??now,updated:now};
  return {expected,head,rows,removed};
}

async function committed(adapter,prior,snapshot,name) {
  const {expected,head,rows,removed}=diff(prior,snapshot,name);
  await adapter.publish(expected,head,rows,removed);
  return {head,...snapshot};
}

async function openExact(open,view,options) {
  const engine=await open(view.files,{...options,mtimes:view.mtimes});
  try {
    const {files,mtimes}=await engine.snapshotWithTimes();
    checkFiles(view.files,files);
    checkFiles(view.mtimes,mtimes);
    return engine;
  }catch(e){await engine.close();throw e;}
}

// Public Session methods build normal requests. Only their dispatch and
// lifetime differ for a saved browser collection.
class SavedSession extends Session {
  #adapter;
  #open;
  #options;
  #engine;
  #view;
  #catalog;
  #queue=Promise.resolve();
  #closing;
  #fault;

  constructor(adapter,open,options,engine,view) {
    super(undefined,options);
    this.#adapter=adapter;
    this.#open=open;
    this.#options=options;
    this.#engine=engine;
    this.#view=view;
    this.#catalog=engine.catalog;
  }

  get info(){return {...this.#view.head};}
  get version(){return this.#view.head.version;}
  get catalog(){return structuredClone(this.#catalog);}

  #schedule(fn) {
    if(this.#closing)return Promise.reject(closed());
    const task=this.#queue.then(()=>{if(this.#fault)throw this.#fault;return fn();});
    this.#queue=task.catch(()=>{});
    return task;
  }

  async #restore() {
    try {
      await this.#engine.close();
      this.#engine=await openExact(this.#open,this.#view,this.#options);
    }catch(e){
      // A failed restoration must not expose speculative state.
      this.#fault=e;
      throw e;
    }
  }

  async send(request) {
    const args=structuredClone(request);
    if(!['snapshot','plan','run','sync'].includes(args.action))throw TypeError('Unknown saved session request');
    return this.#schedule(async()=>{
      const before=this.#engine.version;
      // Durable versions survive a new module instance, whose own version
      // starts at one. Leave stale input checking to Blood.
      const current=args.if_version;
      if(current!==undefined)args.if_version=current===this.version||current===BigInt(this.version)?before:0;
      try {
        const reply=await this.#engine.send(args);
        if(this.#engine.version!==before) {
          if(!reply.valid || !['run','sync'].includes(args.action))throw damage();
          const snapshot=await this.#engine.snapshotWithTimes();
          const catalog=this.#engine.catalog;
          this.#view=await committed(this.#adapter,this.#view,snapshot,this.#view.head.name);
          this.#catalog=catalog;
        }
        return {...reply,version:this.version};
      } catch(e) {
        if(args.action==='run'||args.action==='sync')await this.#restore();
        throw e;
      }
    });
  }

  refresh() {
    return this.#schedule(async()=>{
      const state=await this.#adapter.load(this.#view.head.name);
      if(state.head.id!==this.#view.head.id)throw new BrowserStoreError('replaced','This collection was deleted and recreated. Open it again.');
      if(state.head.version<this.version)throw damage();
      if(state.head.version===this.version)return false;
      const view=restored(state);
      const engine=await openExact(this.#open,view,this.#options);
      const old=this.#engine;
      this.#view=view;
      this.#engine=engine;
      this.#catalog=engine.catalog;
      await old.close();
      return true;
    });
  }
  close(){return this.#closing??=this.#queue.then(()=>this.#engine.close());}
}

// Separate the storage protocol so tests can interrupt a publish after
// planning and before the atomic write without mocking Blood.
export function hostedSessions(open,adapter) {
  let stopped=false;
  const check=()=>{if(stopped)throw closed();};
  return {
    async list() {
      check();
      const rows=await adapter.list();
      return rows.sort((a,b)=>b.updated-a.updated || (a.name<b.name?-1:a.name>b.name?1:0));
    },
    async create(label,files={},options={}) {
      check();
      const name=nameOf(label);
      const source=structuredClone(files);
      const engine=await open(source,options);
      try {
        const snapshot=await engine.snapshotWithTimes();
        checkFiles(source,snapshot.files);
        const view=await committed(adapter,undefined,snapshot,name);
        return new SavedSession(adapter,open,options,engine,view);
      } catch(e){await engine.close();throw e;}
    },
    async open(label,options={}) {
      check();
      const name=nameOf(label);
      const state=restored(await adapter.load(name));
      if(name!==state.head.name)throw damage();
      const engine=await openExact(open,state,options);
      return new SavedSession(adapter,open,options,engine,state);
    },
    async remove(info) {
      check();
      const {id,version}=info??{};
      if(!id || !Number.isSafeInteger(version)||version<1)throw TypeError('Expected a saved collection and its version');
      return adapter.remove({name:nameOf(info.name),id,version});
    },
    close(){if(!stopped){stopped=true;adapter.close();}},
  };
}

export async function openBrowserLibrary(bytes,{database}={}) {
  const open=await wasmSessions(bytes);
  return hostedSessions(open,await openDatabase(database));
}
