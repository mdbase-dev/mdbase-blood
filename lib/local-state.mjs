// The Markdown is authoritative. This database holds identities, path
// aliases and the fingerprints needed to recover an interrupted file batch.
// It does not index or keep a second copy of the user's note bodies.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdirSync, lstatSync, realpathSync} from 'node:fs';
import {join, resolve, sep, parse} from 'node:path';
import {stat, transaction} from './files.mjs';
import {ensureDirectory, failure, unsafe} from './host-lock.mjs';
import {recoverDirectory} from './journal.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const problem=reason=>failure('store',reason,
  'Check the local identity database and file journal before retrying. Keep a copy of the collection.');
const applicationId=0x4d444249;
const ddl=`
  CREATE TABLE identity_store (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL
  ) STRICT;
  CREATE TABLE records (
    id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL,
    revision TEXT NOT NULL, file_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE aliases (name TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT;
  CREATE INDEX alias_targets ON aliases(id);
  CREATE TABLE pending (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    id TEXT NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL
  ) STRICT;
`;

function databasePath(host,stateDir) {
  const external=typeof stateDir==='string' && stateDir.length>0;
  const dir=external?resolve(stateDir):join(host.dir,'blood');
  if(external) {
    const base=parse(dir).root;
    let parent=base;
    // Refuse redirects, including a missing child of a symlinked ancestor,
    // before creating anything in a caller-selected state directory.
    for(const component of dir.slice(base.length).split(sep).filter(Boolean)){
      parent=join(parent,component);
      if(stat(parent)?.isSymbolicLink())throw unsafe(parent);
    }
    mkdirSync(dir,{recursive:true,mode:0o700});
  }
  ensureDirectory(dir);
  const path=join(realpathSync(dir),'blood-v1.sqlite');
  for(const ext of ['','-wal','-shm','-journal']){
    const f=stat(path+ext);
    if(f && (!f.isFile() || f.nlink!==1))throw unsafe(path+ext);
  }
  // A custom state location must not let two folders accidentally share IDs.
  const root=lstatSync(host.root,{bigint:true});
  return {path,origin:external?root.dev+':'+root.ino:'local'};
}

export function localFileId(source) {
  return source ? source.id+':'+source.birth : '';
}
export function identityDelta(effects,aliases) {
  const remove=[], put=[];
  for(const {id,path,revision} of effects) {
    if(revision)put.push({id,path,revision,file_id:''});
    else remove.push(id);
  }
  return {remove,put,aliases};
}

export class LocalState {
  #db;
  #queries=new Map();
  constructor(host,stateDir) {
    const {path,origin}=databasePath(host,stateDir);
    this.#db=new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      this.#atomic(()=>{
        const version=this.#stmt('PRAGMA user_version').get().user_version;
        const app=this.#stmt('PRAGMA application_id').get().application_id;
        if(!version && !app && !this.#stmt('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.#db.exec(ddl+'PRAGMA application_id='+applicationId+'; PRAGMA user_version=1;');
          this.#stmt('INSERT INTO identity_store VALUES(1,?)').run(origin);
        } else if(version!==1 || app!==applicationId)throw problem('Unknown identity database format');
        const saved=this.#stmt('SELECT origin FROM identity_store WHERE singleton=1').get();
        if(saved?.origin!==origin)throw problem('State directory belongs to a different folder');
      });
    } catch(e) { this.close(); throw e; }
  }
  #stmt(sql) {
    if(!this.#queries.has(sql))this.#queries.set(sql,this.#db.prepare(sql));
    return this.#queries.get(sql);
  }
  #atomic(run) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.#db.exec('COMMIT');
    } catch(e) {
      if(this.#db.isTransaction)this.#db.exec('ROLLBACK');
      throw e;
    }
  }
  load() {
    if(this.#stmt('SELECT 1 FROM pending LIMIT 1').get())
      throw problem('An interrupted file transaction needs recovery. Close and reopen the folder');
    const prior=this.#stmt('SELECT * FROM records ORDER BY path').all();
    const names=this.#stmt('SELECT name,id FROM aliases ORDER BY name').all();
    return {prior,aliases:Object.fromEntries(names.map(({name,id})=>[name,id]))};
  }
  // Publish a new scan, updating just the bindings that changed.
  sync(previous,bindings,aliases) {
    const before=new Map(previous.prior.map(b=>[b.id,b]));
    const put=[];
    for(const row of bindings){
      const old=before.get(row.id);
      if(!old || old.path!==row.path || old.file_id!==row.file_id || old.revision!==row.revision)put.push(row);
      before.delete(row.id);
    }
    const remove=[...before.keys()];
    const names=Object.keys(aliases);
    const changed=names.length!==Object.keys(previous.aliases).length ||
      names.some(k=>aliases[k]!==previous.aliases[k]);
    if(put.length||remove.length||changed)this.finish(undefined,{put,remove,aliases:changed?aliases:undefined});
  }
  // All writes are serialized by host.lock. The file journal becomes
  // visible only after this independent SQL transaction is durable.
  prepare({id,entries},delta) {
    const files=entries.map(({name,original,next})=>({name,old:original?.hash??null,new:next?.hash??null}));
    const raw=JSON.stringify({files,delta});
    this.#stmt('INSERT INTO pending VALUES(1,?,?,?)').run(id,raw,sha(id+raw));
  }
  abort(id) { this.#stmt('DELETE FROM pending WHERE id=?').run(id); }
  finish(id,delta) {
    this.#atomic(()=>{
      if(id) {
        if(!this.#stmt('DELETE FROM pending WHERE id=?').run(id).changes)throw problem('Missing prepared journal');
      } else if(this.#stmt('SELECT 1 FROM pending LIMIT 1').get())throw problem('Unsettled file transaction');
      // Vacate all old paths first, including any reused by another record.
      const drop=this.#stmt('DELETE FROM records WHERE id=?');
      for(const key of delta.remove)drop.run(key);
      for(const row of delta.put)drop.run(row.id);
      const put=this.#stmt('INSERT INTO records VALUES(?,?,?,?)');
      for(const row of delta.put)put.run(row.id,row.path,row.revision,row.file_id);
      if(delta.aliases) {
        this.#db.exec('DELETE FROM aliases');
        const alias=this.#stmt('INSERT INTO aliases VALUES(?,?)');
        for(const [name,key] of Object.entries(delta.aliases))alias.run(name,key);
      }
      if(delta.aliases || delta.remove.length)this.#db.exec('DELETE FROM aliases WHERE id NOT IN (SELECT id FROM records)');
    });
  }
  recover(host,engine,observe) {
    const saved=this.#stmt('SELECT * FROM pending WHERE singleton=1').get();
    if(!saved)return;
    const {id,payload,checksum}=saved;
    if(sha(id+payload)!==checksum)throw problem('Damaged pending identity update');
    const {files,delta}=JSON.parse(payload);
    let accepted;
    if(stat(join(host.root,transaction))) {
      const plan=recoverDirectory(engine,host.root,{expectedId:id});
      if(plan.id!==id)throw problem('A different file transaction needs recovery');
      host.check();
      const done=recoverDirectory(engine,host.root,{apply:true,expectedId:id});
      if(done.id!==id)throw problem('File journal changed during recovery');
      accepted=done.status==='committed';
    } else {
      // The writer either died before journal publication, or retired it
      // before updating SQLite. A separate recovery tool may also have run.
      const current=observe().files;
      const matches=side=>files.every(entry=>{
        const hash=Object.hasOwn(current,entry.name)?sha(current[entry.name]):null;
        return hash===entry[side];
      });
      if(matches('new'))accepted=true;
      else if(matches('old'))accepted=false;
      else throw problem('Files match neither side of the prepared identity update');
    }
    host.check();
    if(accepted)this.finish(id,delta);
    else this.abort(id);
  }
  close() {
    this.#queries.clear();
    this.#db.close();
  }
}
