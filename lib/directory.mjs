// Node adapter for local, trusted directories. A cooperating writer holds
// one mkdir lock. An external editor can still race a multi-file update.
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { plan } from './collection.mjs';

const decoder = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
const transaction = '.mdbase-blood-txn';
const stat = path => lstatSync(path,{throwIfNoEntry:false});
const conflict = name => Object.assign(new Error('Collection changed: ' + name),{code:'concurrent_modification'});

function source(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
    if (info.size > limit) throw new RangeError('Collection exceeds the byte limit at ' + path);
    try { return decoder.decode(readFileSync(fd)); }
    catch (cause) { throw new Error('Cannot read UTF-8 text at ' + path,{cause}); }
  } finally { closeSync(fd); }
}

function scan(engine, root, { maxBytes = 64 * 1024 * 1024, maxFiles = 50000 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxFiles) || maxFiles <= 0)
    throw new RangeError('Invalid snapshot limits');
  const files = Object.create(null);
  let bytes = 0;
  let count = 0;
  function read(name) {
    if (++count > maxFiles) throw new RangeError('Too many collection files');
    files[name] = source(join(root,name), maxBytes - bytes);
    bytes += Buffer.byteLength(files[name]);
    if (bytes > maxBytes) throw new RangeError('Collection exceeds the byte limit');
  }
  const config = stat(join(root,'mdbase.yaml'));
  if (config) {
    if (!config.isFile()) throw new Error('mdbase.yaml must be a regular file');
    read('mdbase.yaml');
  }
  const [catalog] = engine({op:'collection', files, operations:[{op:'describe'}]}).results;
  const extensions = new Set(['md','json','base', ...catalog.record_extensions]);
  const pending = [''];
  while (pending.length) {
    const prefix = pending.pop();
    const entries = readdirSync(join(root,prefix),{withFileTypes:true,encoding:'buffer'});
    for (const entry of entries.sort((a,b) => Buffer.compare(a.name,b.name))) {
      const name = decoder.decode(entry.name);
      if (name.startsWith('.') || name.toLowerCase() === 'node_modules') continue;
      const key = prefix + name;
      if (entry.isDirectory()) { pending.push(key + '/'); continue; }
      if (!entry.isFile() || key === 'mdbase.yaml') continue;
      const dot = name.lastIndexOf('.');
      if (key === 'mdbase.lock.yaml' || key === 'mdbase.provisions.yaml' || (dot >= 0 && extensions.has(name.slice(dot+1).toLowerCase()))) read(key);
    }
  }
  return files;
}

function checkParents(root, name, created) {
  let base = root;
  for (const part of name.split('/').slice(0,-1)) {
    base = join(base,part);
    const info = stat(base);
    if (!info && created) {
      mkdirSync(base,{mode:0o700});
      created.push(base);
    } else if (!info?.isDirectory()) throw new Error('Unsafe or missing parent: ' + base);
  }
}

function durableFile(path, data) {
  const fd = openSync(path,'wx',0o600);
  try {
    writeFileSync(fd,data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function commit(engine, root, prior, changes, options) {
  const names = Object.keys(changes).filter(name => changes[name] !== (prior[name] ?? null)).sort();
  if (!names.length) return [];
  const checked = engine.batch(names.map(path => ({op:'check_path',path})));
  const entries = names.map((name,i) => {
    if (checked[i] !== 'ok') throw new Error('Refusing ' + name + ' (' + checked[i] + ')');
    return {name, original:Object.hasOwn(prior,name), remove:changes[name] === null, index:i};
  });
  const dir = join(root,transaction);
  mkdirSync(dir,{mode:0o700});
  const created = [], undo = [];
  let cleanup = true;
  try {
    const current = scan(engine,root,options);
    for (const name of new Set([...Object.keys(prior), ...Object.keys(current)])) {
      if (prior[name] !== current[name]) throw conflict(name);
    }
    durableFile(join(dir,'manifest.json'),JSON.stringify({version:1,entries},null,2));
    for (const {name, remove, index} of entries) {
      if (!remove) durableFile(join(dir,index+'.new'),changes[name]);
    }
    for (const {name,original,remove,index} of entries) {
      checkParents(root,name,created);
      const dest = join(root,name), backup = join(dir,index+'.old'), next = join(dir,index+'.new');
      const old = stat(dest);
      if (original) {
        if (!old?.isFile() || old.nlink !== 1) throw conflict(name);
        renameSync(dest,backup);
        undo.push(() => {
          checkParents(root,name);
          linkSync(backup,dest);
        });
        if (source(backup,Infinity) !== prior[name]) throw conflict(name);
        if (!remove) chmodSync(next,old.mode & 0o777);
      } else if (old) throw conflict(name);
      if (remove) continue;
      // Hard links give an exclusive install. A concurrent create fails
      // instead of silently overwriting another writer's file.
      linkSync(next,dest);
      const installed = stat(next);
      undo.push(() => {
        checkParents(root,name);
        const info = stat(dest);
        if (info?.ino !== installed.ino || info?.dev !== installed.dev || source(dest,Infinity) !== changes[name])
          throw conflict(name);
        unlinkSync(dest);
      });
    }
    durableFile(join(dir,'committed'),'1\n');
    return names;
  } catch (error) {
    const errors = [];
    for (const revert of undo.reverse()) {
      try { revert(); } catch (cause) { errors.push(cause); }
    }
    for (const path of created.reverse()) {
      try { rmdirSync(path); }
      catch (e) { if (!['ENOTEMPTY','EEXIST'].includes(e.code)) errors.push(e); }
    }
    if (errors.length) {
      cleanup = false;
      throw new AggregateError([error,...errors], 'Partial rollback. Inspect backups at ' + dir);
    }
    throw error;
  } finally {
    if (cleanup) rmSync(dir,{recursive:true,force:true});
  }
}

// A preview is bound to the original bytes, including other records used
// by uniqueness and link checks. commit() uses a private copy of its writes.
export function openDirectory(engine, directory, options = {}) {
  const root = realpathSync(directory);
  if (stat(join(root,transaction))) throw new Error('Busy or interrupted transaction at ' + join(root,transaction));
  const files = scan(engine,root,options);
  return {
    root, files:Object.freeze(files),
    plan(operations) {
      const reply = plan(engine,files,operations,options);
      const valid = reply.valid;
      const changes = Object.assign(Object.create(null), reply.changes);
      let done = false;
      function apply() {
        if (!valid) throw new Error('Cannot commit a failed plan');
        if (done) throw new Error('Already applied');
        done = true;
        return commit(engine,root,files,changes,options);
      }
      return { ...reply, apply };
    }
  };
}

