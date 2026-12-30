// The optional in-process Linux transport. No native code is loaded until
// the caller explicitly opens this backend. All calls run on this thread.
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createEngine} from './engine.mjs';
import {startSession} from './session.mjs';
import {historyFactory} from './resident-history.mjs';
import {replicaFactory} from './replica-session.mjs';

const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
export function openEmbedded(addon=new URL('../build/mdbase-engine.node',import.meta.url)){
  const path=typeof addon==='string'?resolve(addon):fileURLToPath(addon);
  const lib=createRequire(path)(path);
  const engine=createEngine(input=>lib.replay(typeof input==='string'?encoder.encode(input):input));
  const openSession=async(files={},options={})=>{
    const handle=lib.open();
    return startSession({
      command(text){
        const bytes=encoder.encode(text);
        if(bytes.length>128*1024*1024)throw new RangeError('Session request too large');
        return decoder.decode(lib.command(handle,bytes));
      },
      close(){lib.close(handle);}
    },files,options);
  };
  return Object.freeze({
    engine,openSession,openHistory:historyFactory(openSession),...replicaFactory(openSession),
    zipBackup:source=>lib.zip(source),
  });
}
