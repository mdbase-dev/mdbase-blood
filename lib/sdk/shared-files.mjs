import {ReplicaError} from '../replica.mjs';

// Bytes in these caller-owned stores are plaintext. A peer can publish
// only its own new file intents. A reference in someone else's proposal
// never prompts us to look for bytes to upload on their behalf.
function manifest(engine,args){
  const out=engine({op:'replica_transfers',...args});
  if(!out.valid)throw new ReplicaError(out.error??{code:'invalid_response'});
  return out.attachments;
}

async function read(store,file,sdk,signal){
  signal?.throwIfAborted();
  const data=await store.get(file.revision);
  signal?.throwIfAborted();
  if(data==null)throw new ReplicaError({code:'file_missing'});
  if(!(data instanceof Uint8Array)||data.byteLength!==file.size)throw new ReplicaError({code:'file_mismatch'});
  const bytes=new Uint8Array(data);
  if(sdk.revisionOf(bytes)!==file.revision)throw new ReplicaError({code:'file_mismatch'});
  return bytes;
}

// Check the destination even when put() reports success. The source may
// disappear between offers, and a concurrent writer may win the insert.
async function copy(source,dest,file,sdk,signal,counts){
  signal?.throwIfAborted();
  if(!await dest.has(file.revision)){
    const bytes=await read(source,file,sdk,signal);
    await dest.put(file.revision,bytes);
    counts.count++;
    counts.bytes+=file.size;
  }
  await read(dest,file,sdk,signal);
}

export class SharedFiles {
  #files;#shared;#sdk;#engine;
  #verified=new Map();
  constructor(sdk,engine,files,shared,log){
    if(!files||!log||!shared||typeof sdk.revisionOf!=='function'||
      ['get','has','put'].some(method=>typeof shared[method]!=='function'))
      throw TypeError('sharedFiles requires a file store, a local files store and a log');
    this.#sdk=sdk;this.#engine=engine;this.#files=files;this.#shared=shared;
  }
  begin(log,signal){
    const published={count:0,bytes:0},fetched={count:0,bytes:0};
    return {
      log:{
        read:(head,options)=>log.read(head,options),
        append:async packet=>{
          signal?.throwIfAborted();
          const items=manifest(this.#engine,{direction:'publish',entries:packet.entries});
          for(const file of items){
            await copy(this.#files,this.#shared,file,this.#sdk,signal,published);
          }
          signal?.throwIfAborted();
          return log.append(packet);
        },
      },
      fetch:async objects=>{
        signal?.throwIfAborted();
        const live=new Map();
        for(const file of manifest(this.#engine,{direction:'fetch',objects:objects??{}})){
          const key=file.revision;
          signal?.throwIfAborted();
          if(this.#verified.get(key)!==file.size||!await this.#files.has(key)){
            await copy(this.#shared,this.#files,file,this.#sdk,signal,fetched);
          }
          live.set(key,file.size);
        }
        signal?.throwIfAborted();
        // FileStore is immutable. Recheck presence each round. Forget
        // old revisions here without deleting any caller-owned objects.
        this.#verified=live;
        return {published,fetched};
      },
    };
  }
}
