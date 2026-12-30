import {parentPort} from 'node:worker_threads';
import {parse,formatReply} from './engine.mjs';
import {openLibraryProcess} from './library-process.mjs';

function fromText(text) {
  if(!text || !text.trim())return {};
  try { return parse(text); }
  catch(e) { throw Object.assign(e,{code:'invalid_json',help:'Pass a JSON object.'}); }
}
function problem(e) {
  const detail=e.cause?.error;
  if(detail?.code)return {error:detail};
  const code=e.code==='concurrent_modification'?'conflict':
    typeof e.code==='string'&&/^[a-z_]+$/.test(e.code)?e.code:'io';
  const help=e.help??(code==='conflict'?'The folder changed. Rescan and check the record before retrying.':
    'Check the folder, the host lock and any interrupted file transaction.');
  const error={code,message:e.message,help};
  if(code==='conflict')error.reason='concurrent_modification';
  for(const key of ['host','stale','reason','issues','target'])if(Object.hasOwn(e,key))error[key]=e[key];
  return {error};
}

let folder;
async function dispatch(job) {
  if(job.action==='open'){
    const opts=fromText(job.options)??{};
    const init=job.init===undefined?undefined:fromText(job.init)??{};
    const backend=opts.backend??process.env.MDBASE_BLOOD_BACKEND??'wasm';
    if (backend==='standalone') folder=await openLibraryProcess(job.root,init,opts);
    else {
      const {LocalFolder}=await import('./local-folder.mjs');
      folder=await LocalFolder.open(job.root,init,{...opts,backend});
    }
    return {ok:true};
  }
  if(job.action==='close'){
    try { await folder?.close(); }
    finally { folder=undefined; }
    return {ok:null};
  }
  return folder.call(job.op,fromText(job.args)??{});
}

async function handle(job) {
  try { parentPort.postMessage(formatReply(await dispatch(job))); }
  catch(e) { parentPort.postMessage(formatReply(problem(e))); }
  finally { if(!folder)parentPort.close(); }
}

// The native subprocess is asynchronous. Await it before receiving the
// next operation, including a close queued behind a write.
let tail=Promise.resolve();
parentPort.on('message',job=>{ tail=tail.then(()=>handle(job)); });
