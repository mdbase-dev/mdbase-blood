// A private SQLite file per peer or log. Confirmed entries are insert-only.
// Work on a detached, verified snapshot, then compare versions under the
// write lock. No lock is held over a planner or transport call.
export {SQLiteFileStore} from './stored-files.mjs';
import {statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {formatReply,parse} from './engine.mjs';
import {Replica,ReplicaLog,ReplicaError,synchronize} from './replica.mjs';

const schema=[
  'CREATE TABLE mdb_replica_seed(singleton INTEGER PRIMARY KEY CHECK(singleton=1), seed TEXT NOT NULL) STRICT',
  'CREATE TABLE mdb_replica_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL CHECK(generation>=0), seq INTEGER NOT NULL CHECK(seq>=0), hash TEXT NOT NULL, checksum TEXT NOT NULL, queue TEXT NOT NULL) STRICT',
  'CREATE TABLE mdb_replica_entry(seq INTEGER PRIMARY KEY CHECK(seq>0), entry TEXT NOT NULL) STRICT',
];
const tables=['mdb_replica_entry','mdb_replica_seed','mdb_replica_state'];
const call=Symbol('call'),existing=Symbol('existing'),extend=Symbol('extend');
function fail(code){throw new ReplicaError({code});}
function ensure(condition){if(!condition)fail('corrupt_store');}
function archiveParts(peer){
  const {entries,pending,rejected,checksum,...seed}=parse(peer.serialize());
  return {entries,checksum,seed:formatReply(seed),queue:formatReply({pending,rejected})};
}
function transact(db,write,work){
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
  try {
    const reply=work();
    db.exec('COMMIT');
    return reply;
  } catch(error) {
    try {db.exec('ROLLBACK');} catch{}
    throw error;
  }
}
function installed(db){
  const found=db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  if(!found.length)return false;
  if(found.length!==tables.length || found.some((o,i)=>o.name!==tables[i]))fail('wrong_store');
  return true;
}
function initialize(db,blank) {
  const data=archiveParts(blank);
  transact(db,true,()=>{
    if(installed(db))return;
    for(const sql of schema)db.exec(sql);
    db.prepare('INSERT INTO mdb_replica_seed VALUES(1,?)').run(data.seed);
    db.prepare('INSERT INTO mdb_replica_state VALUES(1,0,0,?,?,?)').run(blank.head.hash,data.checksum,data.queue);
  });
}
function assemble(row,rows){
  ensure(row?.seq===rows.length && Number.isSafeInteger(row.generation) && row.generation>=0);
  const entries=rows.map(({seq,entry},i)=>{
    ensure(seq===i+1);
    return parse(entry);
  });
  const initial=parse(row.seed),queue=parse(row.queue);
  ensure(initial && queue && Array.isArray(queue.pending) && queue.rejected);
  return formatReply({...initial,entries,pending:queue.pending,rejected:queue.rejected,checksum:row.checksum});
}

class StoredEndpoint {
  #db;
  #engine;
  #type;
  #collection;
  #device;
  #seed;
  #current;
  #list;
  #stamp;
  #insert;
  #save;
  #cached;
  constructor(engine,path,options,Type,readOnly=false) {
    if(Type===ReplicaLog && options?.device!==undefined)fail('wrong_endpoint');
    const blank=options===existing?undefined:new Type(engine,options);
    const mayCreate=blank!==undefined&&!readOnly&&!options[existing];
    if(!mayCreate&&!statSync(path,{throwIfNoEntry:false})?.isFile())fail('missing_store');
    this.#engine=engine;
    this.#type=Type;
    this.#collection=blank?.collection;
    this.#device=blank?.device;
    const db=this.#db=new DatabaseSync(path,{readOnly});
    try {
      db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
      if(!installed(db)){
        if(!mayCreate)fail('wrong_store');
        initialize(db,blank);
      }
      this.#current=db.prepare('SELECT * FROM mdb_replica_state JOIN mdb_replica_seed USING(singleton) WHERE singleton=1');
      this.#list=db.prepare('SELECT seq,entry FROM mdb_replica_entry ORDER BY seq');
      this.#stamp=db.prepare('SELECT * FROM mdb_replica_state WHERE singleton=1');
      this.#insert=db.prepare('INSERT INTO mdb_replica_entry VALUES(?,?)');
      this.#save=db.prepare('UPDATE mdb_replica_state SET generation=generation+1,seq=?,hash=?,checksum=?,queue=? WHERE singleton=1');
      const {row,peer}=this.#load();
      this.#seed=row.seed;
      this.#collection=peer.collection;
      if(options.initial!==undefined) {
        const origin=row.seq===0?peer.head:parse(peer.serialize()).entries[0].previous;
        if(origin.hash!==blank.head.hash)fail('wrong_initial');
      }
    } catch(error){this.close();throw error;}
  }
  #load(){
    if(!this.#db)fail('closed_store');
    const {row,rows}=transact(this.#db,false,()=>({row:this.#current.get(),rows:this.#list.all()}));
    const text=assemble(row,rows);
    const peer=text===this.#cached?.text?this.#cached.peer:this.#type.restore(this.#engine,text);
    if((this.#collection!==undefined&&peer.collection!==this.#collection)||peer.device!==this.#device)fail('wrong_endpoint');
    ensure(peer.head.hash===row.hash && peer.head.seq===row.seq);
    ensure(this.#seed===undefined || this.#seed===row.seed);
    this.#cached={text,peer};
    return {row,peer,text};
  }
  #commit(row,peer){
    const data=archiveParts(peer);
    // Blood emits properties in record order. JSON.stringify enumerates
    // integer keys first, so a seed with IDs "11" then "2" can have two
    // spellings. Keep checking the exact original bytes on each load.
    ensure((data.seed===row.seed || data.seed===formatReply(parse(row.seed))) &&
      data.entries.length>=row.seq);
    return transact(this.#db,true,()=>{
      const current=this.#stamp.get();
      ensure(current);
      if(current.generation!==row.generation || current.checksum!==row.checksum)return false;
      ensure(current.hash===row.hash && current.seq===row.seq && current.queue===row.queue);
      for(let seq=row.seq+1;seq<=data.entries.length;seq++)this.#insert.run(seq,formatReply(data.entries[seq-1]));
      const result=this.#save.run(peer.head.seq,peer.head.hash,data.checksum,data.queue);
      ensure(result.changes===1);
      return true;
    });
  }
  // An archive can be much larger than one exchange page. Validate the
  // entire target and require the current log as an exact prefix on every
  // retry. Publish its suffix in one write transaction.
  [extend](archive) {
    const incoming=ReplicaLog.restore(this.#engine,archive);
    if(incoming.collection!==this.collection)fail('wrong_collection');
    for(let attempt=0;attempt<64;attempt++){
      const {row,peer}=this.#load();
      const added=incoming.extensionLength(peer.head);
      if(added&&!this.#commit(row,incoming))continue;
      if(added)this.#cached=undefined;
      return {added,head:incoming.head};
    }
    fail('store_busy');
  }
  [call](mutate,work) {
    for(let attempt=0;attempt<64;attempt++){
      const {row,peer,text}=this.#load();
      // Discard references to mutable working state before calling the host.
      // A failed transaction must always reload what was durable.
      if(mutate)this.#cached=undefined;
      const answer=work(peer);
      if(!mutate)return answer;
      const next=peer.serialize();
      if(next!==text&&!this.#commit(row,peer))continue;
      this.#cached={text:next,peer};
      return answer;
    }
    fail('store_busy');
  }
  get collection(){return this.#collection;}
  get device(){return this.#device;}
  get head(){return this.#load().peer.head;}
  get pending(){return this.#load().peer.pending;}
  get generation(){return this.#load().row.generation;}
  witness(id){return this[call](false,p=>p.witness(id));}
  receipt(id){return this[call](false,p=>p.receipt(id));}
  view(){return this[call](false,p=>p.view());}
  serialize(){return this[call](false,p=>p.serialize());}
  asCollection(){return this[call](false,p=>p.asCollection());}
  close(){
    const db=this.#db;
    this.#db=this.#cached=undefined;
    db?.close();
  }
  [Symbol.dispose](){this.close();}
}
export function storedReader(engine,path,options) {
  return new StoredEndpoint(engine,path,options??existing,options?Replica:ReplicaLog,true);
}

export class StoredReplica extends StoredEndpoint {
  static open(engine,path,options){return new StoredReplica(engine,path,{...options,[existing]:true});}
  constructor(engine,path,options){super(engine,path,options,Replica);}
  submit(id,ops,options){return this[call](true,p=>p.submit(id,ops,options));}
  receive(packet){return this[call](true,p=>p.receive(packet));}
  receiveChecked(packet,validate){
    return this[call](true,p=>{
      const result=p.receive(packet);
      if(result.status==='applied'&&validate(p.view())!==undefined)
        throw TypeError('A synchronous validation returning void is required');
      return result;
    });
  }
  offer(options){return this[call](true,p=>p.offer(options));}
  sync(log,options){return synchronize(this,log,options);}
}
export class StoredReplicaLog extends StoredEndpoint {
  static open(engine,path){return new StoredReplicaLog(engine,path,existing);}
  extend(archive){return this[extend](archive);}
  extensionLength(after){return this[call](false,p=>p.extensionLength(after));}
  constructor(engine,path,options){super(engine,path,options,ReplicaLog);}
  append(packet){return this[call](true,p=>p.append(packet));}
  read(after,options){return this[call](false,p=>p.read(after,options));}
}
