// External record ingestion has a 1 MiB ceiling. A larger note written
// through the local API is still a record, but its exact bytes have to
// match the accepted (or recovering) version. Read only that exception.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {observedSource} from './files.mjs';

const maximum=1024*1024;
const sha=text=>createHash('sha256').update(text).digest('hex');
const fixed=new Set(['mdbase.yaml','mdbase.lock.yaml','mdbase.provisions.yaml']);

const native=fileURLToPath(new URL('../build/mdbase',import.meta.url));

// UTF-16 code unit order and 64-bit big-endian lengths, shared with
// directory_fingerprint. Domain-separate the snapshot from note hashes.
// This only certifies equality. Errors or differences need a fresh scan.
export function fingerprint(files) {
  const h=createHash('sha256'),size=Buffer.alloc(8);
  function add(text) {
    size.writeBigUInt64BE(BigInt(Buffer.byteLength(text)));
    h.update(size).update(text);
  }
  add('mdbase-blood:folder:1');
  for(const key of Object.keys(files).sort()) { add(key); add(files[key]); }
  return h.digest('hex');
}
export function verified(root,live) {
  if(live.blocked.size || live.sources.size<128 || live.sources.size>50000)return false;
  const r=spawnSync(native,['--host-fingerprint',root],{encoding:'utf8'});
  return r.status===0 && r.stdout===fingerprint(live.files)+'\n';
}

// Cold starts can gather content, exact stamps and birth times in one
// native walk. Zip every observation together so a platform with missing
// metadata, an unsupported path or a blocked document takes the full
// per-file admission path. Never partially install a native observation.
export function initialView(root,{maxFiles,maxBytes}) {
  if(process.platform!=='linux')return;
  const r=spawnSync(native,['--host-snapshot',root],{encoding:'utf8',maxBuffer:128*1024*1024});
  if(r.status!==0)return;
  const [suffixes,definitions,rows]=JSON.parse(r.stdout);
  if(!Array.isArray(rows) || rows.length>maxFiles)return;
  const files=Object.create(null),sources=new Map();
  let bytes=0;
  for(const row of rows) {
    const [key,text,signature,id,birth,modifiedMs]=row;
    if(Object.hasOwn(files,key))return;
    if(row.length===1) {
      if(!key.endsWith('/mdbase.yaml'))return;
      files[key]='';
      continue;
    }
    const size=Buffer.byteLength(text);
    bytes+=size;
    if(size>maximum || bytes>maxBytes)return;
    files[key]=text;
    sources.set(key,{text,signature,id,birth,modifiedMs,bytes:size});
  }
  return {files,sources,definitions,extensions:new Set(suffixes),count:rows.length,bytes,blocked:new Map()};
}

export class LocalInputs {
  blocked=new Map();
  #state;
  #pending;
  constructor(state,pending) {
    this.#state=state;
    if(pending)this.#pending=new Map(pending.map(row=>[row.name,row]));
  }
  // Ask Blood for path safety in batches. Externally-created non-portable
  // names must not block reads or turn into targets of a link rewrite.
  classify(engine,names,previous) {
    const check=names.filter(path=>!previous?.sources.has(path));
    for(let j=0;j<check.length;j+=512) {
      const page=check.slice(j,j+512);
      const reasons=engine.batch(page.map(path=>({op:'check_path',path})));
      for(const [i,path] of page.entries())
        if(reasons[i]!=='ok')this.blocked.set(path,reasons[i]);
    }
  }
  read(root,path,limit,previous) {
    if(this.blocked.has(path))return;
    const skip=reason=>{this.blocked.set(path,reason);};
    let allowed;
    const admit=size=>{
      if(size<=maximum)return true;
      const pending=this.#pending?.get(path);
      const existing=this.#state.largeDigest(path,Number(size));
      allowed=[existing,pending?.old,pending?.new].filter(Boolean);
      return allowed.length>0;
    };
    let entry;
    try { entry=observedSource(join(root,path),limit,previous,admit); }
    catch(e) {
      if(e.code==='invalid_utf8')return skip(e.code);
      throw e;
    }
    if(!entry || (allowed&&!allowed.includes(sha(entry.text))))return skip('oversized');
    return entry;
  }
  refused(live) {
    for(const [path,reason] of this.blocked)
      if(fixed.has(path) || live.definitions.some(dir=>path.startsWith(dir)))
        return [{code:reason==='oversized'?'resource_ingest_document_limit':'resource_rejected',
          severity:'error',location:path,type:null,details:{reason},
          message:reason==='oversized'?'A definition or configuration file exceeds the 1 MiB limit.':
            'A configuration or definition file could not be admitted.'}];
  }
}

export function sameInputs(a,b) {
  if(!a || a.sources.size!==b.sources.size || a.blocked.size!==b.blocked.size)return false;
  for(const [path,entry] of b.sources)if(a.sources.get(path)!==entry)return false;
  for(const [path,reason] of b.blocked)if(a.blocked.get(path)!==reason)return false;
  // Nested collections have a sentinel but no observedSource.
  return Object.keys(a.files).length===Object.keys(b.files).length &&
    Object.keys(b.files).every(k=>Object.hasOwn(a.files,k));
}
