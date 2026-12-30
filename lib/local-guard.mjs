// A read-only Blood subprocess keeps the exact bytes it sent on open.
// Its continued existence never proves a write safe. Every journaled save
// asks for a new, whole-tree byte comparison while the lease is held.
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

export async function startGuard(root,limits) {
  if(process.platform!=='linux')return;
  const child=spawn(native,['--host-guard',root],{stdio:['pipe','pipe','ignore']});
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
    const guard={
      close,
      advance(prior,next,paths) {
        if(stopped)return;
        if(busy||prior!==view||next.blocked.size||next.count>50000){
          close();
          return;
        }
        for(const path of paths)dirty.add(path);
        view=next;
      },
      async check(actual) {
        if(stopped||busy||actual!==view||actual.blocked.size){close();return false;}
        busy=true;
        try {
          let line='\n';
          if(dirty.size){
            const delta=Object.create(null);
            for(const key of dirty)delta[key]=view.files[key]??null;
            line=JSON.stringify(delta)+'\n';
            if(Buffer.byteLength(line)>2*max)throw new Error('oversized guard update');
          }
          child.stdin.write(line);
          if((await reader.take(1))[0]!==49||stopped)throw new Error('guard mismatch');
          dirty.clear();
          return true;
        } catch {
          await close();
          return false;
        } finally {busy=false;}
      },
    };
    return {disk:view,guard};
  } catch {
    await close();
    return;
  }
}
