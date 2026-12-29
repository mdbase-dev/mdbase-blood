import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

export const decoder = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
export const transaction = '.mdbase-blood-txn';
export const stat = path => lstatSync(path,{throwIfNoEntry:false});
export const conflict = name => Object.assign(new Error('Collection changed: ' + name),{code:'concurrent_modification'});

export function source(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
    if (info.size > limit) throw new RangeError('Collection exceeds the byte limit at ' + path);
    try { return decoder.decode(readFileSync(fd)); }
    catch (cause) { throw new Error('Cannot read UTF-8 text at ' + path,{cause}); }
  } finally { closeSync(fd); }
}
