// A single local file. The exact log plus its replay, never a list of
// caller-selected filenames, determines the offset and hash of every blob.
import {parse} from './engine.mjs';
import {instantiate} from './wasm.mjs';
import {ReplicaError} from './replica.mjs';

const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const magic=encoder.encode('mdbase-blood/backup/1\n');
const start=magic.length+4;
const limit=64*1024*1024;
export const maxBackupBytes=2*limit+start+32;

function requireBackup(ok,code){
  if(!ok)throw new ReplicaError({code});
}
function describe(engine,archive){
  const state=parse(archive);
  const manifest=engine({op:'replica',action:'backup',state});
  if(!manifest.valid)throw new ReplicaError(manifest.error??{code:'invalid_archive'});
  return manifest;
}
async function sha256(data){
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',data));
}
async function verify(bytes,key){
  const digest=await sha256(bytes);
  const revision='sha256:'+Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
  requireBackup(revision===key,'content_mismatch');
}

export async function packBackup(engine,log,files){
  const archive=typeof log==='string'?log:await log.serialize();
  const text=encoder.encode(archive);
  requireBackup(text.length<=limit,'backup_too_large');
  const manifest=describe(engine,archive);
  const output=new Uint8Array(start+text.length+manifest.bytes+32);
  output.set(magic);
  new DataView(output.buffer).setUint32(magic.length,text.length,true);
  output.set(text,start);
  let offset=start+text.length;
  for(const {revision,size} of manifest.attachments){
    const file=await files?.get(revision);
    requireBackup(file!==undefined,'missing_attachment');
    requireBackup(file instanceof Uint8Array&&file.length===size,'content_mismatch');
    output.set(file,offset);
    await verify(output.subarray(offset,offset+size),revision);
    offset+=size;
  }
  output.set(await sha256(output.subarray(0,offset)),offset);
  return output;
}

// Validate the whole input before exposing any data to the destination.
// Taking an owned copy also prevents mutation across asynchronous digests.
export async function openBackup(engine,source){
  requireBackup(source instanceof Uint8Array&&source.length>=start+32&&source.length<=maxBackupBytes,'invalid_backup');
  const data=new Uint8Array(source);
  requireBackup(magic.every((b,i)=>data[i]===b),'invalid_backup');
  const n=new DataView(data.buffer).getUint32(magic.length,true);
  const end=data.length-32;
  requireBackup(n>0&&n<=limit&&start+n<=end,'invalid_backup');
  const hash=await sha256(data.subarray(0,end));
  requireBackup(hash.every((b,i)=>data[end+i]===b),'backup_mismatch');
  const archive=decoder.decode(data.subarray(start,start+n));
  const {collection,head,bytes,attachments}=describe(engine,archive);
  requireBackup(start+n+bytes===end,'invalid_backup');
  const objects=new Map();
  let offset=start+n;
  for(const {revision,size} of attachments){
    const file=data.subarray(offset,offset+size);
    await verify(file,revision);
    objects.set(revision,file);
    offset+=size;
  }
  return Object.freeze({
    collection,head:Object.freeze(head),archive,bytes,
    attachments:Object.freeze(attachments.map(row=>Object.freeze(row))),
    get(revision){return objects.get(revision)?.slice();},
    async restoreFiles(store){
      for(const [key,file] of objects)await store.put(key,file.slice());
    },
  });
}

// Isolate one large binary export from the pages of an open collection.
// Releasing the instance also releases its entire scratch allocation.
export async function zipBackup(wasm,source){
  requireBackup(source instanceof Uint8Array&&source.length>=start+32&&source.length<=maxBackupBytes,'invalid_backup');
  const data=new Uint8Array(source);
  const {e,alloc}=await instantiate(wasm);
  const length=data.length,src=alloc(length),max=128*1024*1024;
  try{
    new Uint8Array(e.memory.buffer,src,length).set(data);
    let size=Math.min(max,length+4096);
    for(let attempt=0;attempt<2;attempt++){
      const capacity=size,dest=alloc(capacity);
      try{
        const n=Number(e.mdbase_backup_zip(src,length,dest,capacity));
        requireBackup(n>0&&n<=max,'invalid_backup_export');
        if(n<=capacity)return new Uint8Array(e.memory.buffer,dest,n).slice();
        size=n;
      }finally{e.blood_free(dest,capacity);}
    }
    throw new ReplicaError({code:'inconsistent_size'});
  }finally{e.blood_free(src,length);}
}
