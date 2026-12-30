import {parse} from '../engine.mjs';
import {fail} from './values.mjs';
import {push} from './live.mjs';

// Keep bytes outside the text history. Store an immutable object before
// capturing its descriptor. Failure can leave unused bytes, never a receipt
// pointing at a partially written object. Persistent callers supply a store.
export class MemoryFileStore {
  #bytes=new Map();
  has(key){return this.#bytes.has(key);}
  get(key){return this.#bytes.get(key)?.slice();}
  put(key,value){
    if(!this.#bytes.has(key))this.#bytes.set(key,new Uint8Array(value));
  }
}

// Match Connect's web and replica upload fragment. The sender can put
// four chunks in flight and resumes at an agreed chunk index.
const chunkSize=1<<20;
const maxBytes=64*1024*1024;
const maxStreams=8;
const idleMs=15*60*1000;
const maxStaged=128*1024*1024;
const now=()=>Date.now();
const revision=raw=>'sha256:'+Array.from(raw,b=>b.toString(16).padStart(2,'0')).join('');
const getId=(wire,value)=>{
  const id=wire.target.dec(value);
  if(typeof id!=='string')fail('invalid_request','file_id_required');
  return id;
};
const getFile=(snap,wireId)=>{
  const key=snap.ids.real(wireId);
  const objects=snap.view.visible.objects??{};
  if(!Object.hasOwn(objects,key))fail('not_found','file_not_found');
  return objects[key];
};
const validCount=n=>Number.isSafeInteger(n)&&n>=0;

export const fileMethods=new Set(['list_files','get_file','read_file','ack_chunks','cancel_stream',
  'open_upload','upload_chunk','commit_upload','abort_upload']);

export class ClientFiles {
  #store;
  #peer;
  #uploads=new Map();
  #nextStream=1;
  constructor(store,peer){
    if(store&&['put','has','get'].some(key=>typeof store[key]!=='function'))throw TypeError('Invalid local file store');
    this.#store=store;
    this.#peer=peer;
  }
  close(){this.#uploads.clear();}
  async #view(snap,meta){
    const id=snap.fileIds.get(meta.path),key=snap.ids.real(id);
    const {content,kind,mtime}=getFile(snap,id);
    const {size,revision:digest}=content;
    if(!validCount(size))fail('too_large','file_size');
    const pending=Object.hasOwn(snap.view.pending_records,key);
    const local=await this.#store?.has(digest);
    return {...meta,id,digest,size,mtime,contentProfile:kind+'_'+content.kind,
      state:!local?'remote':pending?'pending_upload':'materialized',
      confirmedSeq:Object.hasOwn(snap.view.latest,key)?snap.view.latest[key]:0};
  }
  async #get(snap,ref){
    const target=snap.sdk.wire.target.dec(ref);
    const id=typeof target==='string'?target:snap.fileIds.get(target.path);
    if(!id)fail('not_found','file_not_found');
    const file=getFile(snap,id);
    const [meta]=snap.filePage([file.path]).files;
    return this.#view(snap,meta);
  }
  async #list(snap,m){
    const w=snap.sdk.wire;
    const folder=m.get(0)??'';
    if(typeof folder!=='string')fail('invalid_request','file_folder');
    const media=m.has(1)?m.get(1).map(x=>w.mediaClass.dec(x)):undefined;
    const limit=m.get(3)??128;
    if(!validCount(limit)||limit===0||limit>1000)fail('invalid_request','file_limit');
    const token=path=>snap.sdk.revisionOf(JSON.stringify(['files/1',folder,media,snap.version,path]));
    let after;
    if(m.has(2)){
      let cursor;
      try{cursor=JSON.parse(m.get(2));}catch{fail('invalid_request','cursor_invalid');}
      if(!Array.isArray(cursor)||cursor.length!==2||!snap.fileIds.has(cursor[0])||token(cursor[0])!==cursor[1])
        fail('invalid_request','cursor_stale');
      after=cursor[0];
    }
    const page=snap.filePage([...snap.fileIds.keys()],{folder,media,limit,after});
    const files=[];
    for(const meta of page.files)files.push(await this.#view(snap,meta));
    const cursor=page.after?JSON.stringify([page.after,token(page.after)]):undefined;
    return w.listFilesResult.enc({files,cursor,complete:!cursor});
  }
  // A retried capture must return the earlier native identity, even after
  // closing the connector, moving the file or losing the commit response.
  async #replay(snap,p){
    if(!p.mutationId||!Object.hasOwn(snap.view.receipts,p.mutationId))return;
    const archive=parse(await this.#peer.serialize());
    const prior=archive.pending.find(r=>r.id===p.mutationId)??
      archive.entries.find(e=>e.request.id===p.mutationId)?.request;
    const op=prior?.mutation.ops[0];
    if(!op||prior.origin!==archive.device||prior.mutation.ops.length!==1||op.op!=='file_put'||
       op.path!==p.path||op.content.size!==p.size||op.content.revision!==p.digest||
       op.if_revision!==p.ifRevision||p.fileId&&op.id!==snap.ids.real(p.fileId))fail('conflict','mutation_collision');
    return snap.ids.wire(op.id);
  }
  async #open(snap,m){
    const sdk=snap.sdk,w=sdk.wire,p=w.openUploadParams.dec(m);
    if(!this.#store)fail('unavailable','file_store_required');
    if(!validCount(p.size)||p.size>maxBytes)fail('too_large','file_size');
    if(!p.path||p.path.length>4096)fail('invalid_request','file_path');
    let u=this.#uploads.get(p.transfer);
    if(u&&u.binding!==JSON.stringify(p))fail('conflict','transfer_collision');
    if(!u){
      const staged=Array.from(this.#uploads.values()).reduce((n,v)=>n+v.params.size,0);
      if(this.#uploads.size>=maxStreams||staged+p.size>maxStaged)fail('unavailable','transfer_limit');
      const previous=await this.#replay(snap,p);
      const fileId=previous??p.fileId??sdk.uuidv7();
      u={fileId,binding:JSON.stringify(p),mutation:p.mutationId??sdk.uuidv7(),params:p,chunks:new Map(),received:0};
      this.#uploads.set(p.transfer,u);
    }
    u.expiresAt=now()+idleMs;
    return w.openUploadResult.enc({transfer:p.transfer,fileId:u.fileId,chunkSize,received:[...u.chunks.keys()],expiresAt:u.expiresAt});
  }
  #upload(id){
    const u=this.#uploads.get(id);
    if(!u)fail('not_found','transfer_expired');
    return u;
  }
  #chunk(snap,c,m){
    const {transfer,index,bytes}=c.wire.uploadChunkParams.dec(m);
    const u=this.#upload(transfer);
    const expected=Math.min(chunkSize,u.params.size-index*chunkSize);
    if(!validCount(index)||expected<=0||bytes.byteLength!==expected)fail('invalid_request','chunk_size');
    const old=u.chunks.get(index);
    if(old&&!snap.sdk.bytesEqual(old,bytes))fail('conflict','chunk_collision');
    if(!old){
      u.chunks.set(index,new Uint8Array(bytes));
      u.received+=bytes.byteLength;
    }
    u.expiresAt=now()+idleMs;
    push(c,'transfer_progress',{id:transfer,phase:'receiving',done:u.received,total:u.params.size});
    return new Map([[0,u.chunks.size]]);
  }
  async #commit(snap,c,m,submit){
    const transfer=getId(c.wire,m.get(0));
    const u=this.#upload(transfer);
    const p=u.params;
    if(u.received!==p.size)fail('invalid_request','incomplete_upload');
    const bytes=new Uint8Array(p.size);
    for(const [index,chunk] of u.chunks)bytes.set(chunk,index*chunkSize);
    const digest=snap.sdk.revisionOf(bytes);
    if(p.digest&&digest!==p.digest)fail('invalid_request','digest_mismatch');
    // The ambient view may have advanced during the upload. Check the
    // mutation key again before committing, even if open_upload succeeded.
    const prior=await this.#replay(snap,{...p,digest,mutationId:u.mutation});
    if(prior&&prior!==u.fileId)fail('conflict','mutation_collision');
    const key=snap.ids.real(u.fileId);
    if(!prior&&p.ifRevision&&getFile(snap,u.fileId).content.revision!==p.ifRevision)
      fail('conflict','revision','The file changed since it was opened.');
    if(!prior&&p.fileId&&!Object.hasOwn(snap.view.visible.objects??{},key))
      fail('not_found','file_not_found');
    const op={op:'file_put',id:key,path:p.path,
      content:{kind:'blob',revision:digest,size:p.size,blob_id:digest.slice(7),id_epoch:0,part_size:chunkSize}};
    if(p.ifRevision)op.if_revision=p.ifRevision;
    // The private store is addressed by the full plaintext revision.
    // Read back even on deduplication before publishing any metadata.
    await this.#store.put(digest,bytes);
    await this.#verified(digest,p.size,snap.sdk);
    const receipt=await submit(u.mutation,op);
    this.#uploads.delete(transfer);
    return c.wire.receipt.enc(receipt);
  }
  async #verified(digest,size,sdk){
    const bytes=await this.#store?.get(digest);
    if(bytes==null)fail('unavailable','file_not_materialized');
    if(!(bytes instanceof Uint8Array)||bytes.byteLength!==size||sdk.revisionOf(bytes)!==digest)
      fail('unavailable','stored_file_mismatch');
    return bytes;
  }
  async #read(snap,c,m){
    const file=await this.#get(snap,m.get(0));
    if(m.has(2)&&(m.get(2)?.length!==32||revision(m.get(2))!==file.digest))fail('conflict','revision','The file changed since it was opened.');
    const range=m.has(1)?m.get(1):[0,file.size];
    if(!Array.isArray(range)||range.length!==2||!range.every(validCount)||range[0]>file.size-range[1])
      fail('invalid_request','invalid_range');
    if(file.size>maxBytes)fail('too_large','file_size');
    if(c.streams.size>=maxStreams||Array.from(c.streams.values()).reduce((n,s)=>n+s.data.length,0)+range[1]>maxStaged)
      fail('unavailable','transfer_limit');
    const bytes=await this.#verified(file.digest,file.size,snap.sdk);
    const id=this.#nextStream++;
    c.streams.set(id,{data:bytes.slice(range[0],range[0]+range[1]),offset:0,acked:0,expiresAt:now()+idleMs});
    // Permit chunks to precede the response, as on the multiplexed SDK port.
    this.#pump(c,id);
    return new Map([[0,id],[1,c.wire.fileView.enc(file)]]);
  }
  #pump(c,id){
    const stream=c.streams.get(id);
    if(!stream)return;
    // Stay well below the receiver's 8 MiB limit for early chunks.
    while(stream.offset-stream.acked<4*chunkSize){
      const offset=stream.offset,end=Math.min(offset+chunkSize,stream.data.length);
      const last=end===stream.data.length;
      push(c,'file_chunk',{stream:id,offset,bytes:stream.data.subarray(offset,end),last});
      stream.offset=end;
      if(last){c.streams.delete(id);return;}
    }
  }
  async request(snap,c,method,m,submit){
    const t=now();
    for(const [id,u] of this.#uploads)if(u.expiresAt<=t)this.#uploads.delete(id);
    for(const [id,s] of c.streams)if(s.expiresAt<=t){
      c.streams.delete(id);
      push(c,'file_stream_failed',{stream:id,problem:{code:'unavailable',reason:'transfer_expired',
        message:'The local transfer expired',recovery:snap.sdk.ERROR_CODES.unavailable}});
    }
    switch(method){
    case 'list_files':return this.#list(snap,m);
    case 'get_file':return c.wire.fileView.enc(await this.#get(snap,m.get(0)));
    case 'open_upload':return this.#open(snap,m);
    case 'upload_chunk':return this.#chunk(snap,c,m);
    case 'commit_upload':return this.#commit(snap,c,m,submit);
    case 'abort_upload':this.#uploads.delete(getId(c.wire,m.get(0)));return null;
    case 'read_file':return this.#read(snap,c,m);
    case 'ack_chunks':{
      const [id,ack]=[m.get(0),m.get(1)];
      const stream=c.streams.get(id);
      if(stream){
        if(!validCount(ack)||ack>stream.offset)fail('invalid_request','invalid_ack');
        if(ack>stream.acked)stream.acked=ack;
        stream.expiresAt=t+idleMs;
        this.#pump(c,id);
      }
      return null;
    }
    case 'cancel_stream':c.streams.delete(m.get(0));return null;
    default:fail('invalid_request','unknown_file_request');
    }
  }
}
