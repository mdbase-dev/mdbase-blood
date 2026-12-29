// Local, trusted directories. A host snapshot owns the exact file contents
// it saw and binds writes to that snapshot, including unchanged dependencies.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { plan } from './collection.mjs';
import { decoder, transaction, stat, source } from './files.mjs';
import { commit } from './journal.mjs';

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

// A preview is bound to the original bytes, including other records used
// by uniqueness and link checks. commit() uses a private copy of its writes.
export function openDirectory(engine, directory, options = {}) {
  const root = realpathSync(directory);
  if (stat(join(root,transaction))) throw new Error('Busy or interrupted transaction at ' + join(root,transaction) + '. Inspect with recover.');
  const before = lstatSync(root,{bigint:true}).ctimeNs;
  const files = scan(engine,root,options);
  if (before !== lstatSync(root,{bigint:true}).ctimeNs || stat(join(root,transaction))) throw new Error('Snapshot overlapped a transaction, retry');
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
        return commit(engine,root,files,changes,()=>scan(engine,root,options));
      }
      return { ...reply, apply };
    }
  };
}
