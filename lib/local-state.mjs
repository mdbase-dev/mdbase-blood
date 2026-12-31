// The Markdown is authoritative. This database holds identities, path
// aliases and the fingerprints needed to recover an interrupted file batch.
// Cache one accepted view (including note text) so rejecting an outside
// catalog edit after a restart cannot mix incompatible versions. Never use
// cached bytes as a write precondition without checking the live folder.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {closeSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, lstatSync, openSync, realpathSync, constants as F} from 'node:fs';
import {join, resolve, sep, parse} from 'node:path';
import {decoder, stat, transaction} from './files.mjs';
import {ensureDirectory, failure, unsafe} from './host-lock.mjs';
import {recoverOwned,recoveryAsset} from './journal.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const problem=reason=>failure('store',reason,
  'Check the local identity database and file journal before retrying. Keep a copy of the collection.');
// Validate the complete intent before repairing any filesystem paths.
function clientReceipt(receipt) {
  const {mutation,digest,outcome}=receipt??{};
  if(typeof mutation!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(mutation)||
      typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)||!['applied','merged'].includes(outcome))
    throw problem('Damaged SDK receipt');
  if(Object.hasOwn(receipt,'clock_ms')){
    const {clock_ms}=receipt;
    if(!Number.isSafeInteger(clock_ms)||clock_ms<1||clock_ms>253402300799999)
      throw problem('Damaged SDK capture clock');
  }
  return receipt;
}
const assetGroup=delta=>Array.isArray(delta.asset)?delta.asset:[delta.asset];

// The v5 host encodes one file as an object and several as an array in
// the same field. Validate membership against the journal before touching
// it. Bind the new physical IDs only after observing the installed bytes.
function pendingAssets(engine,files,delta) {
  const paths=new Map();
  if(!Object.hasOwn(delta,'asset'))return paths;
  const group=assetGroup(delta);
  if(!delta.client_receipt||Object.hasOwn(delta,'asset_native')||!group.length||group.length>1000)
    throw problem('Damaged pending attachment group');
  const changes=new Map(files.map(entry=>[entry.name,entry]));
  if(changes.size!==files.length)throw problem('Duplicate journal path');
  const ids=new Set([...delta.remove,...delta.put.map(row=>row.id)]);
  const folded=new Map();
  for(const asset of group){
    if(!asset||typeof asset.id!=='string'||typeof asset.from!=='string'||typeof asset.to!=='string'||(!asset.from&&!asset.to)||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(asset.id)||ids.has(asset.id)||
      (!asset.from&&asset.before!=='')||(!asset.to&&asset.after!==''))
      throw problem('Damaged pending attachment');
    ids.add(asset.id);
    for(const name of new Set([asset.from,asset.to])){
      if(name==='')continue;
      const member=changes.get(name);
      if(paths.has(name)||!member||member.old!==(name===asset.from?asset.before:null)||
        member.new!==(name===asset.to?asset.after:null)||member.new===member.old||
        [member.old,member.new].some(x=>x!==null&&!/^[a-f0-9]{64}$/.test(x)))
        throw problem('Attachment and journal do not agree');
      const key=engine({op:'path_key',path:name});
      if(folded.has(key)&&folded.get(key)!==asset)throw problem('Duplicate pending attachment path');
      folded.set(key,asset);
      paths.set(name,asset);
    }
  }
  delta.asset_native=new Map();
  return paths;
}

const observationCache=Symbol('observation cache');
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

const viewDDL=`
  CREATE TABLE accepted (
    path TEXT PRIMARY KEY, digest TEXT NOT NULL, modified INTEGER, content BLOB NOT NULL
  ) STRICT;
  PRAGMA user_version=2;
`;

const holdsDDL=`
  CREATE TABLE file_holds (
    id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, since INTEGER NOT NULL, reason TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version=3;
`;

// Both folder hosts preserve what a user reviewed across restarts.
// Leave file_holds and prepared journal entries readable by older hosts.
const holdVersions=`
  CREATE TABLE IF NOT EXISTS hold_versions (
    id TEXT PRIMARY KEY, since INTEGER NOT NULL, source TEXT NOT NULL,
    saves INTEGER NOT NULL CHECK(saves>0)
  ) STRICT;
`;
const outsideSource=text=>text===undefined?'':sha(text);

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
  checkSidecars(path);
  if(!stat(path))closeSync(openSync(path,F.O_CREAT|F.O_EXCL|F.O_NOFOLLOW|F.O_WRONLY,0o600));
  // A custom state location must not let two folders accidentally share IDs.
  const root=lstatSync(host.root,{bigint:true});
  return {path,expected:lstatSync(path),origin:external?root.dev+':'+root.ino:'local'};
}

function checkSidecars(path,expected){
  for(const ext of ['','-wal','-shm','-journal']){
    const f=stat(path+ext);
    if(f&&(!f.isFile()||f.nlink!==1))throw unsafe(path+ext);
    if(!ext&&expected&&(f?.dev!==expected.dev||f.ino!==expected.ino))throw unsafe(path);
  }
}

// Accepted documents may include private note bodies. A previous host
// or copy may have left a readable file. Only narrow permissions after
// checking this is our database for this root, bound to the same inode.
function protectCache(fd,path,expected) {
  const f=fstatSync(fd);
  if(!f.isFile() || f.nlink!==1 || f.dev!==expected.dev || f.ino!==expected.ino)throw unsafe(path);
  checkSidecars(path,expected);
  if(f.mode&0o077){
    fchmodSync(fd,f.mode&0o600);
    fsyncSync(fd);
  }
}

export function localFileId(source) {
  return source ? source.cachedId??(source.id+':'+source.birth) : '';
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
  #file;
  constructor(host,stateDir) {
    this.#file=databasePath(host,stateDir);
    const {path,origin,expected}=this.#file;
    // On POSIX closing any descriptor for this inode inside a transaction
    // can drop SQLite's process-wide fcntl locks. Close only after COMMIT.
    const fd=openSync(path,F.O_NOFOLLOW|F.O_RDONLY|F.O_NONBLOCK);
    try {
      this.#db=new DatabaseSync(path);
      this.#db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      this.#atomic(()=>{
        const version=this.#stmt('PRAGMA user_version').get().user_version;
        const app=this.#stmt('PRAGMA application_id').get().application_id;
        if(!version && !app && !this.#stmt('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.#db.exec(ddl+'PRAGMA application_id='+applicationId+'; PRAGMA user_version=1;');
          this.#stmt('INSERT INTO identity_store VALUES(1,?)').run(origin);
        } else if(![1,2,3,4,5].includes(version) || app!==applicationId)throw problem('Unknown identity database format');
        this.#requireSchema();
        if(version<2)this.#db.exec(viewDDL);
        if(version<3)this.#db.exec(holdsDDL);
        if(version===5)this.#stmt('SELECT native,id FROM client_assets LIMIT 0').get();
        if(version>=4)this.#stmt('SELECT mutation,digest,outcome FROM client_receipts LIMIT 0').get();
        const saved=this.#stmt('SELECT origin FROM identity_store WHERE singleton=1').get();
        if(saved?.origin!==origin)throw problem('State directory belongs to a different folder');
        protectCache(fd,path,expected);
      });
    } catch(e) { if(this.#db)this.close(); throw e; }
    finally { closeSync(fd); }
  }
  selectJournal(mode){
    if(mode!=='wal'&&mode!=='delete')throw problem('Unknown SQLite journal mode');
    const {path,expected}=this.#file;
    checkSidecars(path,expected);
    const sql=mode==='wal'?'PRAGMA journal_mode=WAL':'PRAGMA journal_mode=DELETE';
    const [selected]=this.#db.prepare(sql).all();
    if(selected?.journal_mode!==mode||this.#db.prepare('PRAGMA synchronous').get().synchronous!==2)
      throw problem('Could not set the requested SQLite journal with FULL synchronization');
    checkSidecars(path,expected);
  }
  #requireSchema(){
    if(this.#stmt("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get())
      throw problem('Unexpected object in the local identity store');
  }
  #hasPublication(){
    return this.#stmt("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_publication'").get();
  }
  #durablePublications(){
    // In DELETE mode also sync the directory after SQLite unlinks the
    // rollback journal. EXTRA has the same guarantees as FULL under WAL.
    this.#db.exec('PRAGMA synchronous=EXTRA');
    if(this.#db.prepare('PRAGMA synchronous').get().synchronous!==3)
      throw problem('Could not enable SQLite EXTRA synchronization');
  }
  enablePublication(){
    this.#durablePublications();
    if(!this.#hasPublication()){
      this.#atomic(()=>{
        this.#db.exec('CREATE TABLE local_publication(singleton INTEGER PRIMARY KEY CHECK(singleton=1),token TEXT NOT NULL,barrier INTEGER NOT NULL CHECK(barrier IN (0,1)),seed INTEGER NOT NULL CHECK(seed IN (0,1))) STRICT');
        this.#db.exec('INSERT INTO local_publication VALUES(1,lower(hex(randomblob(32))),0,1)');
      });
    }else{
      // A killed initializer can leave a visible but unflushed seed, with
      // no active file journal yet. Subsequent decisions have that journal.
      this.#db.exec('UPDATE local_publication SET barrier=1-barrier WHERE singleton=1 AND seed=1');
    }
    this.decision();
  }
  decision(){
    const {path,expected}=this.#file;
    checkSidecars(path,expected);
    const {dev,ino}=lstatSync(path,{bigint:true});
    const token=this.#stmt('SELECT token FROM local_publication WHERE singleton=1').get()?.token;
    if(typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token))throw problem('Invalid file transaction token');
    return {database:dev+':'+ino,token};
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
    // Compare definition operations with the last accepted registry.
    // Do not materialize the cached record bodies for this check.
    const previous_resources=Object.create(null);
    const stamps=this.#stmt('SELECT path,digest,modified FROM accepted');
    stamps.setReturnArrays(true);
    const previous=new Map();
    for(const row of stamps.all())previous.set(row[0],row);
    for(const {path,digest,content} of this.#stmt(`
      SELECT path,digest,content FROM accepted WHERE path IN
        (SELECT path FROM accepted EXCEPT SELECT path FROM records)
      ORDER BY path
    `).iterate()) {
      if(sha(content)!==digest)throw problem('Damaged accepted definition at '+path);
      previous_resources[path]=decoder.decode(content);
    }
    return {prior,aliases:Object.fromEntries(names.map(({name,id})=>[name,id])),previous_resources,[observationCache]:previous};
  }
  largeDigest(path,size) {
    return this.#stmt('SELECT digest FROM accepted WHERE path=? AND length(content)=?').get(path,size)?.digest;
  }
  holdSince(now) {
    if(!this.#stmt("SELECT name FROM sqlite_schema WHERE type='table' AND name='hold_clock'").get())return now;
    const last=this.#stmt('SELECT latest FROM hold_clock WHERE slot=1').get()?.latest;
    if(!Number.isSafeInteger(last) || last<0 || last>=253402300799999)throw problem('Damaged hold clock');
    return Math.max(now,last+1);
  }
  #observeHold({id,since},source,initial=false) {
    let saves=1;
    if(!initial) {
      const prior=this.#stmt('SELECT since,source,saves FROM hold_versions WHERE id=?').get(id);
      if(prior?.since===since) {
        if(prior.saves<1 || prior.saves>=Number.MAX_SAFE_INTEGER)throw problem('Invalid local hold version');
        if(prior.source===source)return;
        saves=prior.saves+1;
      }
    }
    this.#stmt('INSERT OR REPLACE INTO hold_versions VALUES(?,?,?,?)').run(id,since,source,saves);
  }
  // An outside save and an accepted API version can deliberately differ.
  // Use the real file as the editor side. Supply the cached API version to
  // the planner until the user explicitly resolves the hold.
  heldView(live,{maxFiles,maxBytes}) {
    const holds=new Map();
    let view=live,bytes=0;
    const items=this.#stmt(`
      SELECT h.*,r.revision,r.file_id,a.digest,a.modified,a.content
      FROM file_holds AS h
      LEFT JOIN records AS r ON h.id=r.id AND h.path=r.path
      LEFT JOIN accepted AS a ON a.path=h.path ORDER BY h.id
    `);
    // An inadmissible outside file is not a deletion. Keep the last
    // record, if any, in the read view without claiming the current file.
    const skipped=this.#stmt(`
      SELECT r.path,r.revision,r.file_id,a.digest,a.modified,a.content
      FROM records AS r LEFT JOIN accepted AS a ON a.path=r.path WHERE r.path=?
    `);
    const rows=items.all();
    if(rows.length)this.#db.exec(holdVersions);
    const held=new Set(rows.map(row=>row.path));
    for(const path of live.blocked.keys()) {
      if(held.has(path))continue;
      const previous=skipped.get(path);
      if(previous)rows.push(previous);
    }
    for(const row of rows) {
      const {id,path,since,reason,content,digest,modified}=row;
      if(!content || row.revision!=='sha256:'+digest || sha(content)!==digest)
        throw problem('Missing or damaged held record at '+path);
      if(view===live){
        view={files:Object.assign(Object.create(null),live.files),sources:new Map(live.sources)};
        for(const text of Object.values(live.files))bytes+=Buffer.byteLength(text);
      }
      const text=decoder.decode(content);
      const source={text,bytes:content.byteLength,modifiedMs:modified,cachedId:row.file_id};
      bytes+=source.bytes-(view.sources.get(path)?.bytes??0);
      if(bytes>maxBytes)throw problem('Held records exceed the snapshot budget');
      view.files[path]=text;
      view.sources.set(path,source);
      if(id) {
        this.#observeHold(row,live.blocked.has(path)?'unreadable':outsideSource(live.files[path]));
        holds.set(id,{id,path,since,reason});
      }
    }
    if(rows.length && Object.keys(view.files).length>maxFiles)throw problem('Too many held records');
    return {view,holds};
  }

  // Only a refused scan needs the entire cached payload. A valid startup reads
  // the Markdown and compares small fingerprints instead.
  restore(previous,{maxBytes,maxFiles}) {
    const size=this.#stmt('SELECT COUNT(*) AS n,COALESCE(SUM(length(content)),0) AS bytes FROM accepted').get();
    if(size.n>maxFiles || size.bytes>maxBytes)throw problem('Last accepted view exceeds the local snapshot budget');
    const records=new Map(previous.prior.map(row=>[row.path,row]));
    const files=Object.create(null),sources=new Map();
    for(const {path,modified,content,digest} of this.#stmt('SELECT * FROM accepted ORDER BY path').iterate()) {
      const row=records.get(path);
      if(sha(content)!==digest || (row && row.revision!=='sha256:'+digest))
        throw problem('Damaged last accepted document at '+path);
      const text=decoder.decode(content);
      files[path]=text;
      sources.set(path,{text,modifiedMs:modified,bytes:content.byteLength,cachedId:row?.file_id??''});
      records.delete(path);
    }
    if(records.size)throw problem('Incomplete accepted view. Repair the catalog on disk and open again');
    return {files,sources};
  }
  #refresh(before,live,bindings,resources) {
    // The observation is consumed once, by the same lease that loaded it.
    const patch={put:[],remove:[]};
    function add(path,digest) {
      const old=before.get(path);
      before.delete(path);
      const modified=live.sources.get(path)?.modifiedMs??null;
      if(old?.[2]!==modified || old?.[1]!==digest)
        patch.put.push({path,digest,modified,text:live.files[path]});
    }
    for(const {path,revision} of bindings)add(path,revision.slice(7));
    for(const path of resources)add(path,sha(live.files[path]));
    patch.remove=[...before.keys()];
    return patch;
  }
  patch(live,paths) {
    const put=[],remove=[];
    for(const path of paths){
      if(!Object.hasOwn(live.files,path))remove.push(path);
      else {
        const text=live.files[path],modified=live.sources.get(path)?.modifiedMs??null;
        put.push({path,digest:sha(text),modified,text});
      }
    }
    return {put,remove};
  }
  #applyCache(patch) {
    if(!patch)return;
    const erase=this.#stmt('DELETE FROM accepted WHERE path=?');
    for(const path of patch.remove)erase.run(path);
    const save=this.#stmt('INSERT OR REPLACE INTO accepted VALUES(?,?,?,?)');
    for(const {path,digest,modified,text} of patch.put)
      save.run(path,digest,modified,Buffer.from(text));
  }

  // Publish a new scan, updating just the bindings that changed.
  sync(previous,bindings,aliases,live,resources) {
    const put=[];
    let remove=[];
    if(bindings.length!==previous.prior.length||!bindings.every((row,i)=>row===previous.prior[i])){
      const before=new Map(previous.prior.map(b=>[b.id,b]));
      for(const row of bindings){
        const old=before.get(row.id);
        if(!old || old.path!==row.path || old.file_id!==row.file_id || old.revision!==row.revision)put.push(row);
        before.delete(row.id);
      }
      remove=[...before.keys()];
    }
    const names=Object.keys(aliases);
    const changed=names.length!==Object.keys(previous.aliases).length ||
      names.some(k=>aliases[k]!==previous.aliases[k]);
    const cache=this.#refresh(previous[observationCache],live,bindings,resources);
    if(put.length||remove.length||changed||cache.put.length||cache.remove.length)
      this.finish(undefined,{put,remove,aliases:changed?aliases:undefined},cache);
  }
  // All writes are serialized by host.lock. The file journal becomes
  // visible only after this independent SQL transaction is durable.
  prepare({id,entries},delta) {
    const files=entries.map(({name,original,next})=>({name,old:original?.hash??null,new:next?.hash??null}));
    const raw=JSON.stringify({files,delta});
    this.#stmt('INSERT INTO pending VALUES(1,?,?,?)').run(id,raw,sha(id+raw));
  }
  abort(id) { this.#stmt('DELETE FROM pending WHERE id=?').run(id); }
  finish(id,delta,cache,observation,publication) {
    this.#atomic(()=>{
      if(id) {
        if(!this.#stmt('DELETE FROM pending WHERE id=?').run(id).changes)throw problem('Missing prepared journal');
      } else if(this.#stmt('SELECT 1 FROM pending LIMIT 1').get())throw problem('Unsettled file transaction');
      if(publication){
        const {prior,next}=publication;
        const current=this.decision();
        this.#requireSchema();
        if(id||prior.database!==current.database||prior.token!==current.token||
           this.#stmt('UPDATE local_publication SET token=?,seed=0 WHERE singleton=1 AND token=?').run(next,prior.token).changes!==1)
          throw problem('File transaction decision changed');
      }
      this.#applyCache(cache);
      if(Object.hasOwn(delta,'client_receipt')) {
        const {mutation,digest,outcome,clock_ms}=clientReceipt(delta.client_receipt);
        if(clock_ms!==undefined){
          this.#db.exec('CREATE TABLE IF NOT EXISTS client_clock(slot INTEGER PRIMARY KEY CHECK(slot=1),captured INTEGER NOT NULL) STRICT');
          this.#stmt('INSERT INTO client_clock VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET captured=max(captured,excluded.captured)').run(clock_ms);
        }
        this.#stmt('INSERT INTO client_receipts VALUES(?,?,?)').run(mutation,digest,outcome);
      }
      if(delta.asset) {
        const group=assetGroup(delta);
        // Mirror finish_asset in the native host during recovery. A local
        // sequence vouches only for these exact bytes at this path and ID.
        this.#db.exec('CREATE TABLE IF NOT EXISTS client_publications(seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(seq BETWEEN 1 AND 9007199254740991),id TEXT UNIQUE NOT NULL,binding TEXT NOT NULL) STRICT');
        for(const asset of group){
          this.#stmt('DELETE FROM client_publications WHERE id=?').run(asset.id);
          this.#stmt('DELETE FROM client_assets WHERE id=?').run(asset.id);
        }
        for(const asset of group)if(asset.to){
          const key=delta.asset_native.get(asset.id);
          if(!key)throw problem('Missing installed file identity');
          this.#stmt('INSERT INTO client_assets(native,id) VALUES(?,?)').run(key,asset.id);
          const binding=sha([key,asset.id,asset.to,'sha256:'+asset.after].join('\0'));
          this.#stmt('INSERT INTO client_publications(id,binding) VALUES(?,?)').run(asset.id,binding);
        }
      }
      if(delta.release || observation)this.#db.exec(holdVersions);
      if(delta.release) {
        this.#db.exec('CREATE TABLE IF NOT EXISTS hold_clock(slot INTEGER PRIMARY KEY CHECK(slot=1),latest INTEGER NOT NULL) STRICT');
        this.#stmt('INSERT INTO hold_clock SELECT 1,since FROM file_holds WHERE id=? ON CONFLICT(slot) DO UPDATE SET latest=max(latest,excluded.latest)').run(delta.release);
        if(!this.#stmt('DELETE FROM file_holds WHERE id=?').run(delta.release).changes)
          throw problem('Missing hold during resolution');
        this.#stmt('DELETE FROM hold_versions WHERE id=?').run(delta.release);
      }
      if(delta.hold) {
        const {id,path,since,reason}=delta.hold;
        this.#stmt('INSERT INTO file_holds VALUES(?,?,?,?)').run(id,path,since,reason);
      }
      if(observation)this.#observeHold(observation.hold,outsideSource(observation.text),!!delta.hold);
      // Vacate all old paths first, including any reused by another record.
      const drop=this.#stmt('DELETE FROM records WHERE id=?');
      for(const key of delta.remove)drop.run(key);
      for(const row of delta.put)drop.run(row.id);
      const put=this.#stmt('INSERT INTO records VALUES(?,?,?,?)');
      for(const row of delta.put)put.run(row.id,row.path,row.revision,row.file_id);
      if(this.#stmt('SELECT 1 FROM file_holds h LEFT JOIN records r ON h.id=r.id AND h.path=r.path WHERE r.id IS NULL LIMIT 1').get())
        throw problem('A held record would be lost. Resolve the hold first');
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
    if(!saved){
      if(stat(join(host.root,transaction))&&this.#hasPublication()){
        const decision=this.decision();
        const check=()=>{
          host.check();
          const current=this.decision();
          if(current.database!==decision.database||current.token!==decision.token)
            throw problem('File transaction decision changed');
        };
        const settle=next=>{
          // SQL can be visible before the writer completes a sync. Force
          // a durable write, even on a repeated recovery. Give rollback
          // its own token to invalidate any stalled writer's comparison.
          this.#durablePublications();
          check();
          if(this.#stmt('UPDATE local_publication SET barrier=1-barrier,seed=0,token=? WHERE singleton=1 AND token=?')
            .run(next,decision.token).changes!==1)throw problem('File transaction decision changed during recovery');
          decision.token=next;
          this.#db.exec('PRAGMA synchronous=FULL');
        };
        recoverOwned(engine,host.root,{apply:true,check,decision,settle});
      }
      return;
    }
    const {id,payload,checksum}=saved;
    if(sha(id+payload)!==checksum)throw problem('Damaged pending identity update');
    const {files,delta}=JSON.parse(payload);
    if(Object.hasOwn(delta,'client_receipt'))clientReceipt(delta.client_receipt);
    const paths=pendingAssets(engine,files,delta);
    let accepted,disk;
    const matches=(entry,side)=>{
      const {name}=entry;
      if(disk.blocked.has(name))return false;
      const text=Object.hasOwn(disk.files,name);
      const asset=paths.get(name);
      if(asset){
        if(text)return false;
        const file=recoveryAsset(engine,host.root,name);
        if(side==='new'&&name===asset.to)delta.asset_native.set(asset.id,file.native);
        return file.hash===entry[side];
      }
      return (text?sha(disk.files[name]):null)===entry[side];
    };
    if(stat(join(host.root,transaction))) {
      const plan=recoverOwned(engine,host.root,{expectedId:id,expectedFiles:files});
      if(plan.id!==id)throw problem('A different file transaction needs recovery');
      host.check();
      const done=recoverOwned(engine,host.root,{apply:true,expectedId:id,expectedFiles:files,check:host.check});
      if(done.id!==id)throw problem('File journal changed during recovery');
      accepted=done.status==='committed';
    } else {
      // The writer either died before journal publication, or retired it
      // before updating SQLite. A separate recovery tool may also have run.
      disk=observe(files);
      if(files.every(e=>matches(e,'new')))accepted=true;
      else if(files.every(e=>matches(e,'old')))accepted=false;
      else throw problem('Files match neither side of the prepared identity update');
    }
    host.check();
    if(accepted) {
      disk??=observe(files);
      for(const entry of files) {
        if(!matches(entry,'new'))throw problem('Files changed while recovering the accepted view');
      }
      for(const row of delta.put)row.file_id=localFileId(disk.sources.get(row.path));
      this.finish(id,delta,this.patch(disk,files.map(item=>item.name)));
    } else this.abort(id);
  }
  close() {
    this.#queries.clear();
    this.#db.close();
  }
}
