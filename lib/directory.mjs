// Local, trusted directories. A host snapshot owns the exact file contents
// it saw and binds writes to that snapshot, including unchanged dependencies.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { plan, migrationPlan } from './collection.mjs';
import { decoder, transaction, stat, source, observedSource } from './files.mjs';
import { commit } from './journal.mjs';

function scan(engine, root, { maxBytes = 64 * 1024 * 1024, maxFiles = 50000 } = {}, live, previous, extra, added, selection) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxFiles) || maxFiles <= 0)
    throw new RangeError('Invalid snapshot limits');
  const files = Object.create(null);
  let bytes = 0;
  let count = 0;
  const waiting=[];
  function read(name) {
    if (++count > maxFiles) throw new RangeError('Too many collection files');
    if (selection) {
      if(name==='mdbase.yaml')readSelected(name);
      else waiting.push(name);
    } else if (live) {
      const file = observedSource(join(root,name),maxBytes-bytes,previous?.sources.get(name));
      live.sources.set(name,file);
      files[name] = file.text;
      bytes += file.bytes;
    } else {
      files[name] = source(join(root,name), maxBytes - bytes);
      bytes += Buffer.byteLength(files[name]);
    }
    if (bytes > maxBytes) throw new RangeError('Collection exceeds the byte limit');
  }
  function readSelected(name) {
    const file=selection.read(root,name,maxBytes-bytes,previous?.sources.get(name));
    if(!file)return;
    if(live)live.sources.set(name,file);
    files[name]=file.text;
    bytes+=file.bytes;
  }
  const config = stat(join(root,'mdbase.yaml'));
  if (config) {
    if (!config.isFile()) throw new Error('mdbase.yaml must be a regular file');
    read('mdbase.yaml');
  }
  let extensions = previous && previous.files['mdbase.yaml'] === files['mdbase.yaml'] ? previous.extensions : null;
  let definitions = previous?.definitions;
  if (!extensions) {
    const [catalog] = engine({op:'collection', files, operations:[{op:'directory_layout'}]}).results;
    extensions = new Set(['md','json','base', ...catalog.record_extensions]);
    definitions = [catalog.types_folder+'/',catalog.contracts_folder+'/'];
  }
  if (live) Object.assign(live,{extensions,definitions});
  const marker = Buffer.from('mdbase.yaml');
  const pending = [''];
  while (pending.length) {
    const prefix = pending.pop();
    const entries = readdirSync(join(root,prefix),{withFileTypes:true,encoding:'buffer'});
    // The presence of a marker excludes the whole subtree. Retain only a
    // sentinel for Blood and the commit recheck. Never read the child's text.
    if (prefix && entries.some(entry=>entry.name.equals(marker))) {
      if (++count > maxFiles) throw new RangeError('Too many collection files');
      files[prefix+'mdbase.yaml'] = '';
      continue;
    }
    for (const entry of entries.sort((a,b) => Buffer.compare(a.name,b.name))) {
      let name;
      try { name=decoder.decode(entry.name); }
      catch(e) {
        // Such a path can never be addressed by the UTF-8 collection API.
        if(selection)continue;
        throw e;
      }
      if (name.startsWith('.') || name.toLowerCase() === 'node_modules') continue;
      const key = prefix + name;
      if (entry.isDirectory()) { pending.push(key + '/'); continue; }
      if (!entry.isFile() || key === 'mdbase.yaml') continue;
      const dot = name.lastIndexOf('.');
      if (key === 'mdbase.lock.yaml' || key === 'mdbase.provisions.yaml' ||
          definitions.some(folder=>key.startsWith(folder)) ||
          (dot >= 0 && extensions.has(name.slice(dot+1).toLowerCase()))) read(key);
      else if (dot >= 0 && extra?.has(name.slice(dot+1).toLowerCase())) {
        read(key);
        added?.add(key);
      }
    }
  }
  if(selection) {
    selection.classify(engine,waiting,previous);
    for(const name of waiting)readSelected(name);
    if(live)Object.assign(live,{blocked:selection.blocked,count,bytes});
  }
  return files;
}

// Only a writer that already published its journal can rescan while the
// transaction directory exists. Always read complete sources for this check.
export function scanForCommit(engine,root,options,selection) {
  return scan(engine,root,options,undefined,undefined,undefined,undefined,selection);
}

function consistentScan(engine,root,options,live,previous,extra,added,selection) {
  if (stat(join(root,transaction))) throw new Error('Busy or interrupted transaction at ' + join(root,transaction) + '. Inspect with recover.');
  const info = lstatSync(root,{bigint:true});
  if (!info.isDirectory()) throw new Error('Expected a directory at ' + root);
  const before = info.ctimeNs;
  const files = scan(engine,root,options,live,previous,extra,added,selection);
  if (before !== lstatSync(root,{bigint:true}).ctimeNs || stat(join(root,transaction))) throw new Error('Snapshot overlapped a transaction, retry');
  return files;
}

export function observedTimes(live,previous) {
  const times=Object.create(null);
  for(const [path,entry] of live.sources){
    if(previous?.sources.get(path)?.modifiedMs!==entry.modifiedMs||previous.files[path]!==entry.text){
      times[path]=entry.modifiedMs;
    }
  }
  return times;
}

export function observeDirectory(engine, root, options, previous, selection) {
  const live = {sources:new Map()};
  live.files = consistentScan(engine,root,options,live,previous,undefined,undefined,selection);
  return live;
}

// A preview is bound to the original bytes, including other records used
// by uniqueness and link checks. commit() uses a private copy of its writes.
export function openDirectory(engine, directory, options = {}) {
  const root = realpathSync(directory);
  const live=options.fileTimes?observeDirectory(engine,root,options):undefined;
  const files = live?.files??consistentScan(engine,root,options);
  const times=live?observedTimes(live):options.mtimes;
  if(live)options={...options,mtimes:times};
  return {
    root, files:Object.freeze(files),
    ...(times?{mtimes:Object.freeze({...times})}:{}),
    migration(request={}) {
      const reply = migrationPlan(engine,files,request);
      const approved = reply.valid && (reply.mode==='apply'||reply.mode==='restore');
      const changes = Object.assign(Object.create(null),reply.changes);
      const expected = reply.expected_revision;
      const restored = reply.mode==='restore';
      const backup = restored ? undefined : reply.confirmation?.backup_path;
      let done = false;
      function apply() {
        if (!approved) throw Error('Migration requires a valid approved plan');
        if (done) throw Error('Already applied');
        done = true;
        return commit(engine,root,files,changes,()=>scan(engine,root,options),{
          backup,
          verify(current) {
            const checked=engine({op:'migration',mode:'verify',files:current,restored,expected_revision:expected});
            if (!checked.valid) throw Error('Post-migration verification failed. Rolling back.');
          }
        });
      }
      return {...reply,apply};
    },
    plan(operations) {
      // A setup review must see ordinary files it could turn into records.
      // Require every previously observed dependency to remain identical.
      const setup = (Array.isArray(operations) ? operations : [operations]).filter(
        row=>row?.op==='assess_collection_setup' || row?.op==='apply_collection_setup');
      let prior = files;
      let extra;
      if (setup.length) {
        const [coverage] = engine({op:'collection',files:{},operations:[{op:'setup_extensions',operations:setup}]}).results;
        extra = new Set(coverage.extensions);
        if (extra.size) {
          const added = new Set();
          prior = consistentScan(engine,root,options,undefined,undefined,extra,added);
          if (Object.keys(prior).length !== Object.keys(files).length+added.size ||
              Object.keys(files).some(k=>prior[k]!==files[k])) throw Error('Collection changed during setup. Reopen the directory.');
        }
      }
      const reply = plan(engine,prior,operations,options);
      // A pack assessment can be applicable even when moving a seed
      // would leave two definitions of one type. Never commit that catalog.
      const valid = reply.valid && (!Object.keys(reply.changes).length ||
        !reply.results.some(result => result.staged_catalog?.valid === false));
      const changes = Object.assign(Object.create(null), reply.changes);
      let done = false;
      function apply() {
        if (!valid) throw new Error('Cannot commit a failed plan');
        if (done) throw new Error('Already applied');
        done = true;
        return commit(engine,root,prior,changes,()=>scan(engine,root,options,undefined,undefined,extra));
      }
      return { ...reply, valid, apply };
    }
  };
}
