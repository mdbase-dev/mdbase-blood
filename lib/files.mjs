import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

export const decoder = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
export const transaction = '.mdbase-blood-txn';
export const stat = path => lstatSync(path,{throwIfNoEntry:false});
export const conflict = name => Object.assign(new Error('Collection changed: ' + name),{code:'concurrent_modification',path:name});

function stamp(info) {
  return [info.dev,info.ino,info.size,info.ctimeNs,info.mtimeNs].join(':');
}

// Only a live read may use a previous stat observation. The write host always
// reads actual bytes, including during its final optimistic concurrency check.
export function observedSource(path, limit, previous, admit) {
  const info = lstatSync(path,{bigint:true});
  if (!info.isFile()) throw conflict(path);
  if (admit && !admit(info.size)) return;
  const signature = stamp(info);
  if (previous?.signature === signature) {
    if (previous.bytes > limit) throw new RangeError('Collection exceeds the byte limit at ' + path);
    return previous;
  }
  const text = source(path,limit,signature);
  const modifiedMs=Number(info.mtimeNs/1000000n)-(info.mtimeNs%1000000n<0n?1:0);
  return {signature, id:info.dev+':'+info.ino, birth:info.birthtimeNs.toString(), text, bytes:Buffer.byteLength(text),modifiedMs};
}

export function source(path, limit, signature) {
  const bytes=rawSource(path,limit,signature);
  try { return decoder.decode(bytes); }
  catch (cause) { throw Object.assign(new Error('Cannot read UTF-8 text at ' + path,{cause}),{code:'invalid_utf8'}); }
}

export function rawSource(path, limit, signature) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd,{bigint:true});
    if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
    if (info.size > limit) throw new RangeError('Collection exceeds the byte limit at ' + path);
    const before = stamp(info);
    if (signature && before !== signature) throw conflict(path);
    const bytes = readFileSync(fd);
    if (before !== stamp(fstatSync(fd,{bigint:true})) || BigInt(bytes.length) !== info.size) throw conflict(path);
    return bytes;
  } finally { closeSync(fd); }
}
