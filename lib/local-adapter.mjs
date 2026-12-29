// The same open/init/attach/call/close transport expected by the Connect
// package. This module may be loaded via createRequire, so it has no
// top-level await and imports the engine only inside its worker.
import {Worker} from 'node:worker_threads';

const closed=JSON.stringify({error:{code:'closed',message:'the collection is closed',help:'Open it again with Collection.open().'}});
const done=JSON.stringify({ok:null});
const channels=new Map();
let serial=0;

function channel() {
  const worker=new Worker(new URL('./local-worker.mjs',import.meta.url),{
    execArgv:process.execArgv.filter(arg=>arg==='--no-warnings'||arg==='--trace-warnings'),
  });
  const pending=[];
  let failed,closing;
  worker.on('message',message=>{
    pending.shift()?.(message);
    if(!pending.length)worker.unref();
  });
  function fail(reason) {
    failed??=JSON.stringify({error:{code:'worker_failed',message:reason,help:'Reopen the folder and inspect the last operation before retrying.'}});
    for(const ready of pending.splice(0))ready(failed);
  }
  worker.once('error',err=>fail(err.message));
  worker.once('exit',code=>fail('Local worker exited with code '+code));
  function request(job) {
    if(failed)return Promise.resolve(failed);
    if(closing)return Promise.resolve(closed);
    return new Promise(resolve=>{
      pending.push(resolve);
      worker.ref();
      try { worker.postMessage(job); }
      catch(e) {
        pending.pop();
        if(!pending.length)worker.unref();
        resolve(JSON.stringify({error:{code:'invalid_input',message:e.message,help:'Pass serializable arguments.'}}));
      }
    });
  }
  return {
    request,
    call(op,args){return request({action:'call',op,args});},
    close(){return closing??=request({action:'close'});},
  };
}
const cleanup=new FinalizationRegistry(c=>{c.close().catch(()=>{});});

async function connect(root,init,options) {
  const c=channel();
  const reply=await c.request({action:'open',root,init,options});
  if(!JSON.parse(reply).ok)return reply;
  const token=++serial;
  channels.set(token,c);
  return JSON.stringify({ok:true,__channel:token});
}

export class Collection {
  static open(root,options) { return connect(root,undefined,options); }
  static init(root,init,options) { return connect(root,init??'{}',options); }
  static attach(token) {
    const c=channels.get(token);
    if(!c)return {call:async()=>closed,close:async()=>done};
    channels.delete(token);
    const handle={
      call:c.call,
      close(){cleanup.unregister(handle);return c.close();},
    };
    cleanup.register(handle,c,handle);
    return handle;
  }
}
