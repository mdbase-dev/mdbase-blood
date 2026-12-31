import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {statSync} from 'node:fs';

// This optional, append-only sidecar belongs to one trusted collection.
// Publishing a change cannot remove old bytes needed by an offline peer.
const schema='CREATE TABLE mdb_file_bytes(revision TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT, WITHOUT ROWID';
const keyOf=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');

// The repair path needs one writer transaction for preflight and insertion.
export const repairTransaction=Symbol('repairTransaction');

export class SQLiteFileStore {
  #db;
  #has;
  #get;
  #put;
  constructor(filename,{readOnly=false,existing=false}={}){
    if(existing&&!statSync(filename,{throwIfNoEntry:false})?.size)throw Error('Missing attachment database');
    const db=new DatabaseSync(filename,{readOnly});
    try{
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL; '+(readOnly?'BEGIN':'BEGIN IMMEDIATE'));
      const found=db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
      if(!found.length&&!readOnly&&!existing)db.exec(schema);
      else if(found.length!==1||found[0].sql!==schema)throw Error('Expected a dedicated mdbase-blood attachment database');
      db.exec('COMMIT');
      this.#has=db.prepare('SELECT 1 FROM mdb_file_bytes WHERE revision=?');
      this.#get=db.prepare('SELECT content FROM mdb_file_bytes WHERE revision=?');
      this.#put=db.prepare('INSERT INTO mdb_file_bytes VALUES(?,?) ON CONFLICT(revision) DO NOTHING');
      this.#db=db;
    }catch(error){
      if(db.isTransaction)db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  [repairTransaction](write){
    const db=this.#db;
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=write();
      db.exec('COMMIT');
      return result;
    }finally{if(db.isTransaction)db.exec('ROLLBACK');}
  }
  get empty(){return !this.#db.prepare('SELECT 1 FROM mdb_file_bytes LIMIT 1').get();}
  has(key){return !!this.#has.get(key);}
  get(key){
    const content=this.#get.get(key)?.content;
    if(content!==undefined&&keyOf(content)!==key)throw Error('Stored attachment does not match its revision');
    return content;
  }
  put(key,source){
    const bytes=new Uint8Array(source);
    if(keyOf(bytes)!==key)throw TypeError('Attachment does not match its revision');
    if(!this.#put.run(key,bytes).changes)this.get(key);
  }
  close(){
    if(this.#db){this.#db.close();this.#db=undefined;}
  }
  [Symbol.dispose](){this.close();}
}
