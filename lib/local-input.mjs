// External record ingestion has a 1 MiB ceiling. A larger note written
// through the local API is still a record, but its exact bytes have to
// match the accepted (or recovering) version. Read only that exception.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {observedSource} from './files.mjs';

const maximum=1024*1024;
const sha=text=>createHash('sha256').update(text).digest('hex');
const fixed=new Set(['mdbase.yaml','mdbase.lock.yaml','mdbase.provisions.yaml']);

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
        return [{code:'resource_rejected',severity:'error',location:path,type:null,details:{reason},
          message:'A configuration or definition file could not be admitted.'}];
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
