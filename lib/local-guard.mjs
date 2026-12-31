// A read-only Blood subprocess keeps the exact bytes it sent on open.
// A fresh comparison is required while the lease is held. Event checks
// also require the transaction id and separate resource and target checks.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {decoder} from './files.mjs';
import {snapshotView} from './local-input.mjs';

const native=fileURLToPath(new URL('../build/mdbase',import.meta.url));
const max=64*1024*1024;
class Reader {
  #stream;
  #part=Buffer.alloc(0);
  #pos=0;
  constructor(output){this.#stream=output[Symbol.asyncIterator]();}
  async take(count) {
    const out=Buffer.allocUnsafe(count);
    let pos=0;
    while(pos<count) {
      if(this.#pos===this.#part.length){
        const {value,done}=await this.#stream.next();
        if(done)throw new Error('incomplete guard response');
        this.#part=value;
        this.#pos=0;
      }
      const n=this.#part.copy(out,pos,this.#pos,this.#pos+count-pos);
      pos+=n;
      this.#pos+=n;
    }
    return out;
  }
}

// Encode the names and modification times next to the *same* body buffer
// the guard sent. Only the initial, unmodified view can use this transport.
// The ordinary history API remains available for restored and edited views.
export function folderFrame([,,rows],bodies) {
  let size=16;
  for(const [path] of rows)size+=16+Buffer.byteLength(path);
  if(size>max||bodies.length>max)return;
  const header=Buffer.allocUnsafe(size);
  header.write('MDF1',0,'ascii');
  header.writeUInt32LE(size+bodies.length,4);
  header.writeUInt32LE(rows.length,8);
  header.writeUInt32LE(size,12);
  let at=16;
  for(const row of rows) {
    const [key,n,,,,mtime]=row,marker=row.length===1;
    if(!marker&&!Number.isSafeInteger(mtime))return;
    const length=header.write(key,at+16,'utf8');
    header.writeUInt32LE(length,at);
    header.writeUInt32LE(marker?0xffffffff:n,at+4);
    header.writeBigInt64LE(marker?0n:BigInt(mtime),at+8);
    at+=16+length;
  }
  if(at!==size)throw new Error('Incomplete folder frame');
  return [header,bodies];
}

export async function startGuard(root,limits,events=false) {
  if(process.platform!=='linux')return;
  const child=spawn(native,[events?'--host-guard-events':'--host-guard',root],{stdio:['pipe','pipe','ignore']});
  let stopped=false,busy=false;
  const closed=new Promise(resolve=>child.once('close',resolve));
  const close=()=>{
    if(!stopped){
      stopped=true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
    }
    return closed;
  };
  child.on('error',close);
  child.stdin.on('error',close);
  child.stdout.on('error',close);
  const reader=new Reader(child.stdout);
  try {
    const head=await reader.take(8);
    const length=head.readUInt32BE(0),total=head.readUInt32BE(4);
    if(!length||length>max||total>limits.maxBytes||total>max)throw new Error('oversized guard response');
    const rows=JSON.parse(decoder.decode(await reader.take(length)));
    const bodies=await reader.take(total);
    let view=snapshotView(rows,limits,bodies);
    if(!view)throw new Error('invalid guard snapshot');
    if(view.count<128||view.count>50000){
      await close();
      return {disk:view};
    }
    const dirty=new Set();
    // A different observation may reuse the guard only if the owner can
    // account for every changed name. Otherwise fall back to a fresh scan.
    let lastCheck,needsFull=false;
    const guard={
      close,
      get lastCheck(){return lastCheck;},
      advance(prior,next,paths) {
        if(stopped)return;
        if(busy||prior!==view||next.blocked.size||next.count>50000){
          close();
          return;
        }
        for(const path of paths)dirty.add(path);
        view=next;
      },
      // The scanner just admitted a layout change. Retain the child and
      // account for every path, including removals, then require a full
      // comparison and a fresh watch tree before using notifications again.
      rebase(prior,next) {
        if(stopped || busy || prior!==view || next.blocked.size || next.count>50000 || next.count<128) {
          close();
          return false;
        }
        for(const key of Object.keys(prior.files))
          if(prior.files[key]!==next.files[key])dirty.add(key);
        for(const key of Object.keys(next.files))
          if(!Object.hasOwn(prior.files,key))dirty.add(key);
        view=next;
        needsFull=true;
        return true;
      },
      async check(actual,id='') {
        if(needsFull)id='';
        lastCheck=undefined;
        if(stopped||busy||actual!==view||actual.blocked.size){close();return false;}
        busy=true;
        try {
          let line='\n';
          if(dirty.size||events){
            const delta=Object.create(null);
            for(const key of dirty)delta[key]=view.files[key]??null;
            line=JSON.stringify(events?{id,changes:delta}:delta)+'\n';
            if(Buffer.byteLength(line)>2*max)throw new Error('oversized guard update');
          }
          child.stdin.write(line);
          const [reply]=await reader.take(1);
          if(stopped||(reply!==49&&!(reply===50&&events&&id)))throw new Error('guard mismatch');
          lastCheck=reply===50?'events':'folder';
          dirty.clear();
          needsFull=false;
          return true;
        } catch {
          await close();
          return false;
        } finally {busy=false;}
      },
    };
    return {disk:view,guard,frame:folderFrame(rows,bodies)};
  } catch {
    await close();
    return;
  }
}
