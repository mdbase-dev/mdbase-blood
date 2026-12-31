// Local-only connector. The SDK owns framing and the application API.
// One child owns the folder lease and handles every request in Blood.
import {spawn} from 'node:child_process';
import {hostEnvironment} from './host-env.mjs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// Browser-mode test runners can map import.meta.url onto an HTTP
// origin. A host with an explicit binary never needs to resolve it.
const executable=()=>fileURLToPath(new URL('../build/mdbase-data',import.meta.url));

export async function openStdioFolder(sdk,folder,options={}){
  if(!sdk?.framedPort||!sdk?.inProcessConnector||!sdk?.connect||!sdk?.mdbaseError)
    throw new TypeError('Pass the thin client from @mdbase-dev/sdk');
  const {binary=executable(),apply=false,stateDir,signal,app={name:'mdbase-blood',version:'1'},timezone}=options;
  if(typeof apply!=='boolean')throw new TypeError('apply must be boolean');
  if(typeof folder!=='string'||!folder)throw new TypeError('Expected a local folder path');
  signal?.throwIfAborted();
  const env=hostEnvironment(options.threads);
  const args=['serve','--stdio','-C',resolve(folder)];
  if(apply)args.push('--apply');
  if(options.writeCheck!==undefined){
    if(!['folder','events'].includes(options.writeCheck)){
      throw Object.assign(new TypeError('Expected writeCheck to be folder or events'),{code:'invalid_input'});
    }
    args.push('--write-check',options.writeCheck);
  }
  if(options.commitMode!==undefined){
    if(!apply||!['journal','sqlite'].includes(options.commitMode)){
      throw Object.assign(new TypeError('commitMode requires apply and a mode of journal or sqlite'),{code:'invalid_input'});
    }
    args.push('--commit-mode',options.commitMode);
  }
  if(options.stateJournal!==undefined){
    if(!apply||!['wal','delete'].includes(options.stateJournal)){
      throw Object.assign(new TypeError('stateJournal requires apply and a mode of wal or delete'),{code:'invalid_input'});
    }
    args.push('--state-journal',options.stateJournal);
  }
  if(stateDir!==undefined)args.push('--state-dir',resolve(stateDir));

  let child,done;
  const connector=sdk.inProcessConnector({connect(){
    if(child)throw sdk.mdbaseError('unavailable','Open a new folder session to reconnect');
    child=spawn(binary,args,{env,stdio:['pipe','pipe','pipe']});
    let stderr='',closing=false,error;
    const fail=reason=>{error??=reason;};
    const ch={
      write(bytes){
        if(closing)throw sdk.mdbaseError('unavailable','Folder connection closed');
        // The SDK can pipeline requests. Bound queued input if the reader stops.
        if(child.stdin.writableLength+bytes.byteLength>64*1024*1024){
          throw sdk.mdbaseError('unavailable','Folder request queue is full');
        }
        child.stdin.write(bytes);
      },
      close(){
        if(closing)return;
        closing=true;
        child.stdin.end();
      }
    };
    const port=sdk.framedPort(ch);
    done=new Promise(resolve=>child.once('close',(code,signal)=>{
      const detail=stderr.trim()||error?.message||'Folder process stopped ('+(signal??code)+')';
      const problem=code===0&&!error?undefined:sdk.mdbaseError('unavailable',detail);
      ch.onclose(problem);
      resolve(problem);
    }));
    child.on('error',fail);
    child.stdin.on('error',fail);
    child.stdout.on('error',fail);
    child.stderr.on('error',fail);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',s=>{stderr=(stderr+s).slice(-8192);});
    child.stdout.on('data',bytes=>ch.ondata(bytes));
    return port;
  }});
  let client;
  try{
    client=await sdk.connect({app,connector,reconnect:false,...(signal&&{signal}),...(timezone&&{timezone})});
  }catch(error){
    if(child)child.stdin.end();
    await done;
    throw error;
  }
  const close=async()=>{
    client.close();
    const error=await done;
    if(error)throw error;
  };
  return {client,refresh:()=>client.getStatus(),close,[Symbol.asyncDispose]:close};
}
