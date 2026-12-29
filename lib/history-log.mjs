// Local persistence for one ordered collection. All transactions are
// synchronous. A caller never waits for Blood while holding a database lock.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {parse,formatReply} from './engine.mjs';

const schema=1;
const tables = `
  CREATE TABLE mdb_history (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    schema_version INTEGER NOT NULL,
    admission TEXT NOT NULL CHECK(admission IN ('local','synced')),
    root TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version>=0), digest TEXT NOT NULL
  ) STRICT;
  -- A large immutable seed must stay off the head page. Updating even a
  -- small integer can force SQLite to rewrite overflow pages in the row.
  CREATE TABLE mdb_initial (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    initial TEXT NOT NULL
  ) STRICT;
  CREATE TABLE mdb_edits (
    version INTEGER PRIMARY KEY,
    parent INTEGER UNIQUE NOT NULL CHECK(parent>=0 AND parent<version),
    id TEXT UNIQUE NOT NULL, request TEXT NOT NULL, entries TEXT NOT NULL,
    previous TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE mdb_checkpoint (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    version INTEGER NOT NULL, digest TEXT NOT NULL,
    state TEXT NOT NULL, checksum TEXT NOT NULL
  ) STRICT;
  CREATE TABLE mdb_conflicts (
    version INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    origin TEXT NOT NULL REFERENCES mdb_edits(id),
    record TEXT NOT NULL, detail TEXT NOT NULL,
    dismissed TEXT REFERENCES mdb_edits(id), PRIMARY KEY(version,ordinal)
  ) STRICT;
  CREATE INDEX mdb_conflicts_record ON mdb_conflicts(record,origin);
  CREATE INDEX mdb_conflicts_open ON mdb_conflicts(version,ordinal) WHERE dismissed IS NULL;
`;

// Lengths delimit exact UTF-8 strings, including arbitrary record inputs.
// This detects damage and drift. It provides no authentication.
function checksum(...parts){
  const h=createHash('sha256');
  for(const value of parts){
    const part=String(value);
    h.update(String(Buffer.byteLength(part))+':');
    h.update(part);
  }
  return h.digest('hex');
}
function stamp({previous,parent,version,id,request,entries}){
  return checksum('edit',previous,parent,version,id,request,entries);
}
export function failure(code,details={}){
  const error=Error('History store '+code,{cause:{valid:false,error:{code,details}}});
  error.code=code;
  return error;
}
function ensure(ok,reason,version){
  if(!ok)throw failure('history_corrupt',{reason,version});
}
export function decode(row){
  ensure(row && stamp(row)===row.digest,'edit checksum',row?.version);
  const {mutations}=parse(row.request), entries=parse(row.entries);
  ensure(Array.isArray(mutations) && Array.isArray(entries) && entries.length===mutations.length &&
    row.version===row.parent+entries.length,'edit count',row.version);
  return {key:row.id,from:row.parent,version:row.version,mutations,entries};
}
function* changes(commit){
  const {key,from,mutations,entries}=commit;
  for(const [i,entry] of entries.entries()){
    for(const op of mutations[i].ops){
      if(op.op==='conflict_dismiss')yield {dismiss:op.mutation,record:JSON.stringify(op.id),by:key};
    }
    for(const [ordinal,conflict] of entry.conflicts.entries()){
      yield {version:from+i+1,ordinal,origin:key,record:JSON.stringify(conflict.id),detail:formatReply(conflict),dismissed:null};
    }
  }
}
export function projectConflicts(commits){
  const all=[];
  for(const commit of commits){
    for(const change of changes(commit)){
      if(change.dismiss){
        for(const item of all){
          if(item.origin===change.dismiss && item.record===change.record && !item.dismissed)item.dismissed=change.by;
        }
      }else all.push(change);
    }
  }
  return all;
}

export class HistoryLog {
  #db;
  #queries=new Map();
  constructor(path){
    this.#db=new DatabaseSync(path);
    try{
      this.#db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    }catch(error){this.close();throw error;}
  }
  #statement(sql){
    let query=this.#queries.get(sql);
    if(!query){
      query=this.#db.prepare(sql);
      this.#queries.set(sql,query);
    }
    return query;
  }
  #atomic(fn){
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const result=fn();
      this.#db.exec('COMMIT');
      return result;
    }catch(error){
      try{this.#db.exec('ROLLBACK');}catch{}
      throw error;
    }
  }
  initialized(){
    const rows=this.#statement("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND type='table'").all();
    if(!rows.length)return false;
    if(!rows.some(r=>r.name==='mdb_history'))throw failure('not_history_store');
    return true;
  }
  initialize(initial,admission){
    this.#atomic(()=>{
      if(this.initialized())return;
      const root=checksum('history',schema,admission,initial);
      this.#db.exec(tables);
      this.#statement('INSERT INTO mdb_initial VALUES(1,?)').run(initial);
      this.#statement('INSERT INTO mdb_history VALUES(1,?,?,?,0,?)').run(schema,admission,root,root);
    });
  }
  header(){
    const row=this.#statement('SELECT * FROM mdb_history JOIN mdb_initial USING(singleton) WHERE singleton=1').get();
    ensure(row,'missing history');
    if(row.schema_version!==schema)throw failure('unsupported_history_version');
    ensure(row.root===checksum('history',schema,row.admission,row.initial),'initial checksum');
    return row;
  }
  head(){
    const head=this.#statement('SELECT version,digest,root FROM mdb_history WHERE singleton=1').get();
    ensure(head,'missing history');
    return head;
  }
  edit(key){
    return this.#statement('SELECT * FROM mdb_edits WHERE id=?').get(key);
  }
  range(after,until,limit){
    return this.#statement('SELECT * FROM mdb_edits WHERE version>? AND version<=? ORDER BY version LIMIT ?')
      .all(after,until,limit);
  }
  anchor(version,root){
    if(version===0)return root;
    const row=this.#statement('SELECT digest FROM mdb_edits WHERE version=?').get(version);
    ensure(row,'missing anchor',version);
    return row.digest;
  }
  saved(head){
    const row=this.#statement('SELECT * FROM mdb_checkpoint WHERE singleton=1').get();
    if(!row)return;
    // A different process can have saved a newer checkpoint after the
    // caller selected its read version. Replay up to the chosen cut.
    if(row.version>head.version && this.head().version>=row.version)return;
    ensure(row.version<=head.version && this.anchor(row.version,head.root)===row.digest &&
      row.checksum===checksum('checkpoint',row.version,row.digest,row.state),'checkpoint checksum',row.version);
    return {version:row.version,digest:row.digest,state:parse(row.state)};
  }
  save(head,state){
    const seal=checksum('checkpoint',head.version,head.digest,state);
    return this.#atomic(()=>{
      const latest=this.head();
      if(latest.version!==head.version || latest.digest!==head.digest)return false;
      this.#statement('INSERT OR REPLACE INTO mdb_checkpoint VALUES(1,?,?,?,?)').run(head.version,head.digest,state,seal);
      return true;
    });
  }
  append(head,id,request,receipts){
    const row={id,request,parent:head.version,previous:head.digest,version:head.version+receipts.length,entries:formatReply(receipts)};
    row.digest=stamp(row);
    if(!Number.isSafeInteger(row.version))throw failure('version_exhausted');
    const commit=decode(row);
    return this.#atomic(()=>{
      const current=this.head();
      if(current.version!==head.version || current.digest!==head.digest)return;
      this.#statement('INSERT INTO mdb_edits(version,parent,id,request,entries,previous,digest) VALUES(?,?,?,?,?,?,?)')
        .run(row.version,row.parent,id,request,row.entries,row.previous,row.digest);
      for(const change of changes(commit)){
        if(change.dismiss){
          this.#statement('UPDATE mdb_conflicts SET dismissed=? WHERE origin=? AND record=? AND dismissed IS NULL')
            .run(id,change.dismiss,change.record);
        }else{
          this.#statement('INSERT INTO mdb_conflicts VALUES(?,?,?,?,?,NULL)')
            .run(change.version,change.ordinal,id,change.record,change.detail);
        }
      }
      this.#statement('UPDATE mdb_history SET version=?,digest=? WHERE singleton=1').run(row.version,row.digest);
      return row;
    });
  }
  conflicts(includeDismissed){
    const sql='SELECT * FROM mdb_conflicts '+(includeDismissed?'':'WHERE dismissed IS NULL ')+'ORDER BY version,ordinal';
    return this.#statement(sql).all().map(row=>({...row}));
  }
  verifyProjection(head,commits){
    const expected=projectConflicts(commits);
    return this.#atomic(()=>{
      const current=this.head();
      if(current.version!==head.version || current.digest!==head.digest)return false;
      ensure(this.#statement('SELECT count(*) AS n FROM mdb_edits').get().n===commits.length,'unreachable edits');
      ensure(isDeepStrictEqual(this.conflicts(true),expected),'conflict index');
      return true;
    });
  }
  close(){this.#db.close();}
}
