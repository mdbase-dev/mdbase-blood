// This file implements the local-host folder protocol. host.json can deny a
// writer (e.g. Obsidian). Only the OS lock can grant a library permission.
import {
  closeSync, constants as F, fstatSync, fsyncSync, ftruncateSync, lstatSync,
  mkdirSync, openSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {source, stat} from './files.mjs';

const same = (a,b) => a && b && a.ino===b.ino && a.dev===b.dev;
const regular = info => info?.isFile() && info.nlink===1;

export function failure(code, message, help, details={}) {
  return Object.assign(Error(message+'. '+help),{code,help,...details});
}

export function unsafe(path) {
  return failure('invalid_path','Invalid or unsafe path '+JSON.stringify(path),
    'Use a real directory and regular files without symlinks or hard links.');
}

export function ensureDirectory(path, mode=0o700) {
  try { mkdirSync(path,{mode}); }
  catch(e) { if(e.code!=='EEXIST')throw e; }
  const info=lstatSync(path);
  if(!info.isDirectory())throw unsafe(path);
  return info;
}

export function flushDirectory(path) {
  const fd=openSync(path,F.O_DIRECTORY|F.O_RDONLY|F.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Use a temporary file on the same volume. The destination is either a
// create-only user file (supplied by the caller) or our own descriptor.
export function publish(directory, bytes, install, mode=0o600) {
  const temp=join(directory,'.blood-'+randomUUID()+'.tmp');
  const fd=openSync(temp,'wx',mode);
  let moved=false;
  try {
    writeFileSync(fd,bytes);
    fsyncSync(fd);
    moved=install(temp);
  } finally {
    closeSync(fd);
    if(!moved)unlinkSync(temp);
  }
  flushDirectory(directory);
}

function descriptor(path) {
  const info=stat(path);
  if(!info)return undefined;
  if(!regular(info))throw unsafe(path);
  if(info.size>4096)return null;
  try {
    const d=JSON.parse(source(path,4096));
    const ms=t=>Number.isSafeInteger(t)&&t>=0;
    if(typeof d?.host==='string' && d.host && ms(d.since_ms) && ms(d.heartbeat_ms)
        && (d.pid==null || (ms(d.pid)&&d.pid<=0xffffffff))
        && (d.device==null || typeof d.device==='string'))return d;
  } catch {}
  return null;
}

function busy(root,d) {
  const host=d?.host??null;
  const stale=!!d && Date.now()-d.heartbeat_ms>60_000;
  const name=host==='daemon'?'the mdbase daemon':host==='obsidian'?'Obsidian':
    host==='library'?'another mdbase library process':host??'another process';
  let help='Another process has this folder open. Close it, or open through it.';
  if(host==='daemon')help='The mdbase daemon hosts this folder. Use the daemon or stop it for this folder.';
  if(host==='obsidian')help=stale?
    'Obsidian announced itself as the host and has not refreshed for a while. Confirm it is closed before using takeOver.':
    'Obsidian hosts this folder. Close the vault there, or edit through the plugin.';
  if(!d)help='Another process has the folder open or .mdbase/host.json is unreadable. Check for another host before using takeOver.';
  return failure('already_hosted',root+' is hosted by '+name,help,{host,stale});
}

const locker=fileURLToPath(new URL('../build/mdbase',import.meta.url));
export function acquireHost(root, takeOver=false, binary=locker) {
  return acquire(root,takeOver,binary,true);
}

// Ordinary unhosted folders do not need a .mdbase directory. If it
// appears after our snapshot, force a retry using the new host lock.
export function withWriter(root,run) {
  const directory=join(root,'.mdbase');
  if(!stat(directory))return run(()=>{
    if(stat(directory))throw busy(root);
  });
  const lease=acquire(root,false,locker,false);
  try { return run(lease.check); }
  finally { lease.close(); }
}

// An inspector may take an existing host lock, but must never create or
// announce a host, refresh timestamps or repair someone else's checkout.
export function acquireInspector(root) {return acquire(root,false,locker,false,true);}

function acquire(root,takeOver,binary,announce,readOnly=false) {
  const dir=join(root,'.mdbase'), path=join(dir,'host.lock'), json=join(dir,'host.json');
  const parent=readOnly?stat(dir):ensureDirectory(dir);
  if(!parent?.isDirectory())throw unsafe(dir);
  function checkDescriptor() {
    const d=descriptor(json);
    if(!takeOver && d!==undefined && d?.host!=='library')throw busy(root,d);
  }
  checkDescriptor();
  const prev=stat(path);
  if(prev && !regular(prev))throw unsafe(path);
  const fd=openSync(path,(readOnly?F.O_RDONLY:(F.O_RDWR|F.O_CREAT))|F.O_NOFOLLOW|F.O_NONBLOCK,0o600);
  let open=true;
  try {
    const original=fstatSync(fd);
    function ownsFile() {
      const file=stat(path);
      return open && regular(file) && same(original,file) && same(parent,stat(dir));
    }
    if(!ownsFile() || (prev && !same(prev,original)))throw unsafe(path);
    // The helper locks the passed open file description. FD 3 in the
    // short-lived child and fd in the worker refer to that same description.
    const child=spawnSync(binary,['--host-lock-fd3'],{stdio:['ignore','pipe','pipe',fd],encoding:'utf8'});
    if(child.error)throw child.error;
    if(child.status===1)throw busy(root,descriptor(json));
    if(child.status!==0 || child.stdout!=='locked\n')throw Error('Unable to lock .mdbase/host.lock');
    if(!ownsFile())throw unsafe(path);
    checkDescriptor();
    if(!announce)return {
      dir,
      check(){
        if(!ownsFile())throw unsafe(path);
        checkDescriptor();
      },
      close(){open=false;closeSync(fd);},
    };
    ftruncateSync(fd,0);
    writeFileSync(fd,process.pid+'\n');
    const now=Date.now();
    const bytes=JSON.stringify({host:'library',pid:process.pid,since_ms:now,heartbeat_ms:now},null,2);
    publish(dir,bytes,temp=>{
      checkDescriptor();
      renameSync(temp,json);
      return true;
    });
    const published=lstatSync(json);
    function owns() {
      const d=stat(json);
      return ownsFile() && regular(d) && same(published,d) && source(json,4096)===bytes;
    }
    return {
      dir,
      check() { if(!owns())throw busy(root,descriptor(json)); },
      close() {
        if(!open)return;
        try { if(owns()){ unlinkSync(json); flushDirectory(dir); } }
        finally { open=false; closeSync(fd); }
      },
    };
  } catch(e) {
    closeSync(fd);
    throw e;
  }
}
