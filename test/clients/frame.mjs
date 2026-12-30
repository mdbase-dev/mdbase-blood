// Only the embedding shell. The unmodified Obsidian sync page owns its
// MessagePort and calls the production SDK on the provided folder connection.
import assert from 'node:assert/strict';
import {MessageChannel} from 'node:worker_threads';
export * from '@mdbase-dev/sdk';

let setup, serial=0;
export function frame(){assert.ok(setup);return setup;}
export function createMdbase(settings){
  const {app,location}=frame();
  assert.equal(settings.environment,'production');
  assert.equal(settings.origin,location.origin);
  return app;
}

export async function loadPage(t,session) {
  const client=session.client;
  const channel=new MessageChannel();
  const requests=new Map(),changes=[];
  const app={
    getSnapshot:()=>({phase:{kind:'ready',collectionId:client.hello.collection,
      connection:{id:client.hello.collection,records:client,files:client.files,isCurrent:()=>true}}}),
    subscribe:()=>()=>{},
    setForeground:active=>assert.equal(active,true),
    close:async()=>{await session.close();},
  };
  let connected=false, next=1;
  const listeners=new Map();
  const window={addEventListener:(type,handler)=>listeners.set(type,handler)};
  const location=new URL('http://127.0.0.1:48080/?vault=test');
  const parent={postMessage(hello){
    assert.equal(hello.type,'hello');
    assert.equal(hello.origin,location.origin);
    assert.ok(!connected);
    listeners.get('message')({source:parent,data:{type:'connect'},ports:[channel.port2]});
    connected=true;
  }};
  channel.port1.onmessage=({data})=>{
    if(data.type==='changes')changes.push(data.batch);
    if(data.type!=='result')return;
    const pending=requests.get(data.id);
    if(!pending)return;
    requests.delete(data.id);
    clearTimeout(pending.timer);
    if(data.ok)pending.resolve(data.value);
    else pending.reject(Object.assign(new Error(data.error?.message),data.error));
  };
  function close(){
    for(const req of requests.values()){
      clearTimeout(req.timer);
      req.reject(new Error('Page closed during request'));
    }
    requests.clear();
    channel.port1.close();
    channel.port2.close();
  }
  t.after(close);
  assert.equal(setup,undefined);
  try{
    setup={app,window,parent,location,navigator:{},isSecureContext:true};
    await import('./page.mjs?instance='+ ++serial);
    assert.ok(connected);
  }finally{setup=undefined;}
  function call(method,...args){
    return new Promise((resolve,reject)=>{
      const id=next++;
      const timer=setTimeout(()=>{
        requests.delete(id);
        reject(new Error('No response to '+method));
      },15000);
      requests.set(id,{timer,resolve,reject});
      channel.port1.postMessage({type:'call',id,method,args});
    });
  }
  // In the vault tests the plugin owns this end of the channel. Use its
  // actual call queue, timeouts, transfer notifications and result handlers.
  function attach(native){
    assert.equal(requests.size,0);
    assert.equal(next,1);
    assert.equal(delete native.call,true);
    native.origin=location.origin;
    native.frame={contentWindow:window};
    native.bridge=channel.port1;
    native.callTimeoutMs=15000;
    channel.port1.onmessage=({data})=>native.onMessage({origin:location.origin,source:window,data});
  }
  return {call,changes,close,attach};
}
