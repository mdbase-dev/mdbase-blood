// Local POSIX hosts. Atomically publish a complete journal before touching a
// user file. The published directory is also the exclusive writer lock.
// After the commit marker, recovery must never undo the transaction.
import {
  closeSync, constants, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync,
  lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { conflict, rawSource, source, stat, transaction } from './files.mjs';
import { withWriter } from './host-lock.mjs';
import {stageLayout, readLayout, inspectLayout, moveDirectories, releaseDirectories, visibleFile} from './journal-layout.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const owner = () => ({pid:process.pid, host:hostname()});
const same = (a,b) => a?.isFile() && b?.isFile() && a.ino === b.ino && a.dev === b.dev;
const cap = 64*1024*1024;
const unsafe = why => new Error('Unsafe or incomplete transaction: '+why);
const busy = () => new Error('Busy or interrupted transaction. Inspect with recover.');
// A snapshot side is UTF-8 text, raw bytes to install, or the {bytes,hash}
// description of a binary file whose contents live in another store.
const described = data => typeof data==='object' && data!==null && !(data instanceof Uint8Array);
const fileData = data => described(data) ? {bytes:data.bytes,hash:data.hash}
  : {bytes:typeof data==='string'?Buffer.byteLength(data):data.byteLength,hash:sha(data)};
export const sameData = (a,b) => a===b ||
  (described(a) && described(b) && a.bytes===b.bytes && a.hash===b.hash);

function syncDir(path) {
  const fd = openSync(path, constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function durableFile(path, data, mode) {
  const fd = openSync(path,'wx',0o600);
  try {
    writeFileSync(fd,data);
    if (mode !== undefined) fchmodSync(fd,mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function* validationBatches(names) {
  if (!names.length || names.length>100000 || new Set(names).size !== names.length) throw unsafe('file count');
  for (const name of names) {
    if (typeof name!=='string' || !name || name.includes('\\') || name.includes('\0') ||
        name.split('/').some(p=>!p || p.startsWith('.') || p.toLowerCase()==='node_modules'))
      throw unsafe('path');
  }
  // Limit each replay envelope, including for long paths.
  for (let j=0;j<names.length;j+=512) {
    yield names.slice(j,j+512);
  }
}
function requireValid(paths,checked) {
  if(!Array.isArray(checked)||checked.length!==paths.length)throw unsafe('missing path decisions');
  for(const [i,path] of paths.entries())
    if(checked[i]!=='ok')throw unsafe(path+' ('+checked[i]+')');
}
function validateNames(engine,names) {
  for(const paths of validationBatches(names))
    requireValid(paths,engine.batch(paths.map(path=>({op:'check_path',path}))));
}

function parents(root, name, created) {
  let base = root;
  for (const part of name.split('/').slice(0,-1)) {
    const parent = base;
    base = join(parent,part);
    const info = stat(base);
    if (!info) {
      if (!created) return false;
      mkdirSync(base,{mode:0o700});
      created.push(base);
      syncDir(parent);
    } else if (!info.isDirectory()) throw new Error('Unsafe parent: ' + base);
    else if (stat(join(base,'mdbase.yaml'))) throw conflict(name);
  }
  return true;
}

// Optional snapshot isolation for a hosted editor. Revalidate known
// resources and every document being replaced, including all parents.
// The journal still verifies each destination immediately before install.
export function verifyTargets(root,prior,names) {
  for(const name of names) {
    const path=join(root,name),expected=prior[name];
    if(typeof expected!=='string'||!parents(root,name))throw conflict(name);
    const info=stat(path);
    if(!info?.isFile() || info.nlink!==1 || info.size!==Buffer.byteLength(expected))throw conflict(name);
    if(source(path,info.size)!==expected)throw conflict(name);
  }
}

// Pending SDK uploads and moves can outlive their native writer. Allow
// another folder host to finish the ID binding without decoding file bytes.
export function recoveryAsset(engine,root,name) {
  validateNames(engine,[name]);
  if(!parents(root,name))return {hash:null};
  const path=join(root,name);
  const st=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(!st)return {hash:null};
  if(!st.isFile()||st.nlink!==1n||st.size>67108864n)throw conflict(name);
  const key=[st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join(':');
  const hash=sha(rawSource(path,Number(st.size),key));
  const next=lstatSync(path,{bigint:true});
  if(key!==[next.dev,next.ino,next.size,next.ctimeNs,next.mtimeNs].join(':'))throw conflict(name);
  return {hash,native:[st.dev,st.ino,st.birthtimeNs].join(':')};
}

function verify(path,expected) {
  const info = stat(path);
  if (!info?.isFile() || info.size!==expected.bytes || sha(rawSource(path,expected.bytes))!==expected.hash)
    throw conflict(path);
  return info;
}

function retire(root,dir,entries,committed,layout) {
  releaseDirectories(dir,layout,committed);
  // Drop links to live files before releasing the lock. Otherwise a crash
  // during cleanup would leave hardlinked notes that a later writer refuses.
  for (const {name,index,original,next} of entries) {
    // An open descriptor may have written to the displaced inode since
    // installation. Refuse to discard that unreviewed copy.
    if(committed&&original)verify(join(dir,index+'.old'),original);
    if(!committed&&next)verify(join(dir,index+'.new'),next);
    const expected = committed ? next : original;
    if (!expected) continue;
    const pin = join(dir,index+(committed?'.new':'.old'));
    const info = stat(pin);
    if (!info) continue;
    if (!parents(root,name) || !same(info,verify(join(root,name),expected))) throw conflict(name);
    unlinkSync(pin);
  }
  syncDir(dir);
  // Release with one rename. A crash during cleanup leaves a hidden retired
  // directory, never an active journal with half its backups missing.
  const retired = join(root,'.mdbase-blood-retired-'+randomUUID());
  renameSync(dir,retired);
  syncDir(root);
  rmSync(retired,{recursive:true,force:true});
}

function install(root,dir,entry,created,pending) {
  const {index,name,original,next} = entry;
  parents(root,name,created);
  const dest = join(root,name);
  if (original) {
    const before = verify(dest,original);
    if (before.nlink!==1 || (before.mode & 0o777)!==original.mode) throw conflict(name);
    const backup = join(dir,index+'.old');
    renameSync(dest,backup);
    // Flush the backup before a new link can occupy this name.
    syncDir(dir);
    if(!pending)syncDir(dirname(dest));
    if (!same(before,verify(backup,original))) throw conflict(name);
  } else if (stat(dest)) throw conflict(name);
  if (next) {
    // Install only if absent. Keep the staged link so recovery can prove
    // exactly which inode this invocation installed.
    linkSync(join(dir,index+'.new'),dest);
    if(!pending)syncDir(dirname(dest));
  }
  pending?.add(dirname(dest));
}

// The old owner's mode belongs to the backup. A different identity
// arriving at this name keeps its own permissions, even at equal hashes.
function modeFor(root,name,original,arrivals) {
  if(!arrivals?.has(name))return original?.mode;
  const from=arrivals.get(name);
  if(from===undefined)return 0o600;
  if(!parents(root,from))throw conflict(from);
  const info=stat(join(root,from));
  if(!info?.isFile() || info.nlink!==1)throw conflict(from);
  return info.mode&0o777;
}

export function commit(engine, root, prior, changes, rescan, migration, hooks) {
  const names = Object.keys(changes).filter(k => hooks?.arrivals?.has(k) || !sameData(changes[k],prior[k] ?? null)).sort();
  if (!names.length) return [];
  const write=check=>commitOwned(engine,root,prior,changes,rescan,migration,hooks,names,check);
  return hooks ? write(hooks.beforeMarker) : withWriter(root,write);
}
function commitOwned(engine,root,prior,changes,rescan,migration,hooks,names,check) {
  const work=journalSteps(engine,root,prior,changes,rescan,migration,hooks,names,check);
  if(hooks?.session)return runLeased(work);
  const first=work.next();
  return first.done?first.value:work.next(first.value).value;
}
// The worker already holds its writer lease. Keep one synchronous journal
// and rollback implementation for both modes, including failed IPC.
async function runLeased(work) {
  let step=work.next();
  while(!step.done) {
    let answer;
    try {answer=await step.value;}
    catch(error){step=work.throw(error);continue;}
    step=work.next(answer);
  }
  return step.value;
}
// Match JournalDecision in Blood. The decision and owner evidence bind
// the manifest to the same SQLite file across host changes and reopens.
function lockIdentity(root){
  const stat=lstatSync(join(root,'.mdbase','host.lock'),{bigint:true});
  return stat.dev+':'+stat.ino;
}
function previousToken({database,token},{id,owner,entries}){
  const [{name,original,next}]=entries;
  return sha(['mdbase-before-4',database,token,id,sha(owner.host),owner.pid,sha(owner.lease),sha(name),
    original.hash,original.bytes,original.mode,next.hash,next.bytes].join('/'));
}
function nextToken({database},digest){
  return sha('mdbase-after-4/'+database+'/'+digest);
}

function abortToken({database},digest){
  return sha('mdbase-abort-4/'+database+'/'+digest);
}

function* journalSteps(engine,root,prior,changes,rescan,migration,hooks,names,check) {
  if(hooks?.session){
    for(const paths of validationBatches(names)){
      const reply=yield hooks.session.send({action:'local_paths',paths});
      requireValid(paths,reply.checks);
    }
  }else validateNames(engine,names);
  const backupIndex=names.indexOf(migration?.backup);
  if (backupIndex>0) names.unshift(...names.splice(backupIndex,1));
  const dir = join(root,transaction);
  if (stat(dir)) throw busy();
  const id = randomUUID();
  const staging = join(root,'.mdbase-blood-preparing-'+id);
  mkdirSync(staging,{mode:0o700});
  const decision=hooks?.decision;
  let published = false, touched = false, committed = false, deciding = false;
  const created = [];
  let entries,layout;
  try {
    if(hooks?.arrivals)layout=stageLayout(root,staging,names.map(name=>({
      name,original:Object.hasOwn(prior,name),next:changes[name]!==null
    })),parents);
    entries = names.map((name,index)=>{
      const dest = join(root,name);
      const info = layout ? visibleFile(root,name,layout) : parents(root,name) ? stat(dest) : undefined;
      const original = Object.hasOwn(prior,name) ? {...fileData(prior[name]),mode:info?.mode & 0o777} : null;
      if (original ? !info?.isFile() || info.nlink!==1 : info) throw conflict(name);
      const next = changes[name]===null ? null : fileData(changes[name]);
      if (next) durableFile(join(staging,index+'.new'),changes[name],modeFor(root,name,original,hooks?.arrivals));
      return {index,name,original,next};
    });
    const journal = {version:layout?3:2,id,owner:owner(),entries};
    if(layout)journal.directories=layout.rows;
    if(decision){
      if(layout||migration||entries.length!==1||!entries[0].original||!entries[0].next||
        entries[0].original.hash===entries[0].next.hash||!hooks.decide)throw unsafe('bad hosted replacement');
      journal.version=4;
      journal.owner.lease=lockIdentity(root);
      journal.previous=previousToken(decision,journal);
    }
    const data = JSON.stringify(journal);
    if (Buffer.byteLength(data)>cap) throw unsafe('manifest too large');
    durableFile(join(staging,'manifest.json'),data);
    syncDir(staging);
    if (stat(dir)) throw busy();
    // The default local writer prepares the identity change in SQLite.
    // In v4 the later SQLite transaction decides the whole publication.
    if(hooks?.prepared)hooks.prepared(journal,sha(data));
    // A second populated directory cannot replace an existing nonempty one.
    renameSync(staging,dir);
    published = true;
    syncDir(root);
    const current = yield rescan();
    if (current!==prior) {
      for (const name of new Set([...Object.keys(prior),...Object.keys(current)]))
        if (!sameData(prior[name],current[name])) throw conflict(name);
    }
    check();
    touched = true;
    if(layout){
      for(const entry of entries)if(!entry.next)install(root,dir,entry,created);
      moveDirectories(root,dir,layout,false,parents,syncDir);
    }
    // Migrations rely on a durable backup before the next change and a
    // layout exchange can move a parent. Preserve those ordering barriers.
    const pending=layout||migration?undefined:new Set();
    for (const entry of entries) {
      if(layout&&!entry.next)continue;
      install(root,dir,entry,created,pending);
      if (entry.name===migration?.backup) verify(join(root,entry.name),entry.next);
    }
    // Persist every changed directory before publishing the marker.
    if(pending)for(const path of pending)syncDir(path);
    if (migration) migration.verify(rescan());
    check();
    if(decision){
      const plan=inspect(engine,root,decision);
      if(plan.digest!==sha(data)||plan.committed||plan.steps[0].action!=='replace')
        throw unsafe('journal changed during installation');
      check();
      // A failed SQLite COMMIT has an uncertain outcome. Leave both
      // pins intact until the next open can read the durable decision.
      deciding=true;
      hooks.decide(nextToken(decision,plan.digest));
      committed=true;
    }else{
      linkSync(join(dir,'manifest.json'),join(dir,'committed'));
      committed = true;
      syncDir(dir);
    }
  } catch (error) {
    if(deciding)throw new Error('Reopen the folder to recover the file transaction at '+dir,{cause:error});
    if (!published) rmSync(staging,{recursive:true,force:true});
    else if (!committed) {
      try {
        if (touched) {
          const journal = inspect(engine,root,decision);
          if(journal.id!==id||journal.committed)throw unsafe('journal changed');
          repair(root,journal);
          for (const path of created.reverse()) {
            try { rmdirSync(path); }
            catch (e) { if (!['ENOTEMPTY','EEXIST'].includes(e.code)) throw e; }
          }
        }
        retire(root,dir,entries,false,layout);
      } catch (recovery) {
        throw new AggregateError([error,recovery],'Rollback stopped. Inspect backups at '+dir);
      }
    } else throw new Error('Commit recorded, cleanup pending at '+dir,{cause:error});
    hooks?.aborted(id);
    throw error;
  }
  try { retire(root,dir,entries,true,layout); }
  catch (error) { throw new Error('Commit recorded. Check journal cleanup at '+root,{cause:error}); }
  return names;
}

function checkOwner(record) {
  if (!Number.isSafeInteger(record?.pid) || record.pid<1 || record.pid>0x7fffffff ||
      typeof record.host!=='string' || record.host!==hostname())
    throw unsafe('unknown writer or different host');
}
function requireDead(record) {
  checkOwner(record);
  try { process.kill(record.pid,0); }
  catch (error) {
    if (error.code==='ESRCH') return;
    throw error;
  }
  throw busy();
}

function checkDigest(record) {
  if (!record || !Number.isSafeInteger(record.bytes) || record.bytes<0 ||
      typeof record.hash!=='string' || !/^[a-f0-9]{64}$/.test(record.hash)) throw unsafe('bad file digest');
}

// Determine the undo step from the actual filesystem. Every intermediate
// undo state can be inspected again if a recovery process itself stops.
function action(root,dir,entry,committed,layout) {
  const {index,name,original,next} = entry;
  const dest = join(root,name);
  const backup = join(dir,index+'.old');
  const staged = join(dir,index+'.new');
  const hasParent = layout || parents(root,name);
  if (original && !hasParent) throw conflict(name);
  const current = layout ? visibleFile(root,name,layout) : hasParent ? stat(dest) : undefined;
  const old = stat(backup);
  const replacement = next && (!committed || stat(staged)) ? verify(staged,next) : undefined;
  if (old) {
    if (!original) throw unsafe('unexpected backup');
    if ((verify(backup,original).mode & 0o777)!==original.mode) throw conflict(name);
  }
  if (committed) {
    if (Boolean(original)!==Boolean(old) || (!next && current)) throw conflict(name);
    if (next) {
      if (!current || (replacement && !same(current,replacement))) throw conflict(name);
      if (!replacement) verify(dest,next);
    }
    return 'keep';
  }
  if (original && !old) {
    // Backup was never taken. Never recreate or replace somebody else's file.
    if (!current || (verify(dest,original).mode & 0o777)!==original.mode) throw conflict(name);
    return 'unchanged';
  }
  if (!current) return old ? 'restore' : 'unchanged';
  if (same(current,old)) return 'unchanged';
  if (!same(current,replacement) || current.nlink!==2) throw conflict(name);
  return old ? 'replace' : 'remove';
}

function inspect(engine,root,decision) {
  const dir = join(root,transaction);
  if (!stat(dir)?.isDirectory()) throw unsafe('expected a journal directory');
  const path = join(dir,'manifest.json');
  const data = source(path,cap);
  const journal = JSON.parse(data);
  const hosted=journal?.version===4;
  if(hosted&&!decision)throw unsafe('reopen the local folder with its original state database');
  if ((!hosted&&(decision||journal?.previous!==undefined||![2,3].includes(journal?.version))) || !Array.isArray(journal.entries) || typeof journal.id!=='string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(journal.id)) throw unsafe('missing or unknown manifest version');
  const {entries,id} = journal;
  checkOwner(journal.owner);
  validateNames(engine,entries.map(e=>e?.name));
  const marker = stat(join(dir,'committed'));
  let committed = !!marker;
  if (committed && !same(marker,stat(path))) throw unsafe('invalid commit marker');
  const allowed = new Set(['manifest.json','committed']);
  entries.forEach((entry,i)=>{
    const {index,name,original,next} = entry;
    if (index!==i || (!original && !next)) throw unsafe('invalid entry');
    if (original!==null) {
      checkDigest(original);
      if (!Number.isInteger(original.mode) || original.mode<0 || original.mode>0o777) throw unsafe('bad file mode');
      allowed.add(index+'.old');
    }
    if (next!==null) {
      checkDigest(next);
      allowed.add(index+'.new');
    }
  });
  const digest=sha(data);
  if(hosted){
    if(typeof journal.owner.lease!=='string'||!journal.owner.lease||entries.length!==1||!entries[0].original||!entries[0].next||entries[0].original.hash===entries[0].next.hash||
       journal.directories!==undefined||committed||typeof journal.previous!=='string'||!/^[a-f0-9]{64}$/.test(journal.previous))
      throw unsafe('bad hosted replacement');
    committed=decision.token===nextToken(decision,digest);
    if(!committed&&decision.token!==abortToken(decision,digest)&&journal.previous!==previousToken(decision,journal))throw unsafe('database and file transaction do not agree');
  }
  const layout=journal.version===3?readLayout(entries,journal.directories,allowed):undefined;
  inspectLayout(root,dir,layout,committed,entries);
  const steps=entries.map(entry=>({name:entry.name,action:action(root,dir,entry,committed,layout)}));
  const claims = [];
  for (const file of readdirSync(dir)) {
    if (allowed.has(file)) continue;
    if (!stat(join(dir,file))?.isFile()) throw unsafe('unexpected directory or symlink');
    if (/^pending-[a-f0-9-]{36}$/.test(file)) continue;
    const claim = /^recover-(\d+)$/.exec(file);
    if (!claim || claim[1]!==String(Number(claim[1]))) throw unsafe('unrecognized file');
    const record = JSON.parse(source(join(dir,file),1024));
    if (record.id!==id) throw unsafe('wrong recovery owner');
    checkOwner(record);
    claims.push({ordinal:Number(claim[1]),record});
  }
  claims.sort((a,b)=>a.ordinal-b.ordinal);
  for (const [i,claim] of claims.entries()) if (claim.ordinal!==i) throw unsafe('recovery history');
  return {id,dir,entries,steps,committed,owner:journal.owner,claims,digest,layout};
}

function repair(root,journal) {
  const {dir,entries,steps,committed,layout} = journal;
  if (committed) return;
  undoFiles(false);
  if(layout){
    moveDirectories(root,dir,layout,true,parents,syncDir);
    undoFiles(true);
  }
  function undoFiles(deletions){
    for(let i=entries.length-1;i>=0;i--){
      const entry=entries[i];
      if(layout&&(!entry.next)!==deletions)continue;
      undo(entry,i);
    }
  }
  function undo(entry,i){
    const {name,index} = entry;
    const todo = action(root,dir,entry,false,layout);
    if (todo!==steps[i].action) throw conflict(name);
    if (todo==='unchanged') {
      // A previous attempt could have died just after relinking .old.
      if(entry.original&&stat(join(dir,index+'.old')))syncDir(dirname(join(root,name)));
      return;
    }
    const dest = join(root,name);
    if (!parents(root,name)) throw conflict(name);
    if (todo==='replace' || todo==='remove') {
      unlinkSync(dest);
      syncDir(dirname(dest));
    }
    if (todo==='restore' || todo==='replace') {
      linkSync(join(dir,index+'.old'),dest);
      syncDir(dirname(dest));
    }
  }
}

// Acquire a recovery slot atomically. If this process also dies, the next
// recovery can claim the following slot after checking all previous owners.
function claimRecovery(journal,lease) {
  const {id,dir,claims,digest} = journal;
  const pending = join(dir,'pending-'+randomUUID());
  durableFile(pending,JSON.stringify({...owner(),id,lease}));
  try {
    // Another recovery can retire the inspected journal before this
    // temporary file is created. Check its generation *after* creating it.
    // Later replacement also removes the unique link source, so linkSync
    // cannot claim the same ordinal in a subsequent writer's journal.
    if (sha(source(join(dir,'manifest.json'),cap))!==digest) throw unsafe('journal changed');
    linkSync(pending,join(dir,'recover-'+claims.length));
    syncDir(dir);
  } finally {
    try { unlinkSync(pending); }
    catch (error) { if (error.code!=='ENOENT') throw error; }
  }
}

export function recoverDirectory(engine,directory,{apply=false}={}) {
  const root = realpathSync(directory);
  if (!apply || !stat(join(root,transaction))) return recoverOwned(engine,root);
  return withWriter(root,check=>recoverOwned(engine,root,{apply:true,check}));
}

export function recoverOwned(engine,directory,{apply=false,expectedId,expectedDigest,expectedFiles,check,decision,settle}={}) {
  const root = realpathSync(directory);
  if (!stat(join(root,transaction))) return {status:'clean',steps:[],applied:false};
  const plan = inspect(engine,root,decision);
  if ((expectedId!==undefined && plan.id!==expectedId)||
      (expectedDigest!==undefined && plan.digest!==expectedDigest)) throw unsafe('different file transaction');
  // A SQL transaction and its directory journal share a UUID. Also
  // verify the ordered file list on each inspection, before claiming a
  // recovery or changing any entry. Snapshot verification below covers
  // the rest of the interval between the claim and repair.
  if (expectedFiles!==undefined && (plan.entries.length!==expectedFiles.length ||
      plan.entries.some(({name,original,next},i)=>{
        const file=expectedFiles[i];
        return file.name!==name || file.old!==(original?.hash??null) || file.new!==(next?.hash??null);
      }))) throw unsafe('pending files and journal do not agree');
  // Only a completion under the exact same exclusive host lock proves
  // the writer has let go without waiting for its process to exit.
  const lease=decision?lockIdentity(root):undefined;
  if(!lease||plan.owner.lease!==lease)requireDead(plan.owner);
  for (const claim of plan.claims) if(!lease||claim.record.lease!==lease)requireDead(claim.record);
  const result = {status:plan.committed?'committed':'interrupted',id:plan.id,steps:plan.steps,applied:false};
  if(plan.layout)result.directories=plan.layout.rows.map(({name,original,identity})=>({name,original,identity}));
  if (!apply) return result;
  check();
  claimRecovery(plan,lease);
  function claimed(){
    const snapshot=inspect(engine,root,decision);
    if(snapshot.digest!==plan.digest || snapshot.committed!==plan.committed ||
        snapshot.claims.length!==plan.claims.length+1 || snapshot.claims.at(-1)?.record.pid!==process.pid)
      throw unsafe('journal changed');
    return snapshot;
  }
  let snapshot=claimed();
  check();
  if(decision){
    settle(plan.committed?decision.token:abortToken(decision,plan.digest));
    snapshot=claimed();
    check();
  }
  repair(root,snapshot);
  retire(root,snapshot.dir,snapshot.entries,snapshot.committed,snapshot.layout);
  return {...result,applied:true};
}
