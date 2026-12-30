import {createRoot} from 'react-dom/client';
import {Library,message} from './chooser.jsx';
import {Suspense,useCallback,useEffect,useState} from 'react';
import {App} from './src/App';
import {AppErrorBoundary} from './src/AppErrorBoundary';
import {NativeEditorGateway} from './src/native-gateway';
import {noteWriter} from './src/workspace-chunks';
import {editorLocaleRuntime} from './src/i18n/runtime';
import {LocaleProvider} from '@mdbase-dev/i18n/react';
import {openLibrary} from './library.mjs';
import {starter} from './starter.mjs';
import {otherApplication,rememberSelection,requestedCollection} from './handoff.mjs';
import '@mdbase-dev/ui/fonts.css';
import '@mdbase-dev/ui/tokens.css';
import '@mdbase-dev/ui/brand.css';
import '@mdbase-dev/ui/controls.css';
import '@mdbase-dev/ui/screens.css';
import '@mdbase-dev/ui/feedback.css';
import '@mdbase-dev/ui/motion.css';
import '@mdbase-dev/ui/palette.css';
import '@mdbase-dev/ui/toast.css';
import '@mdbase-dev/ui/comments.css';
import './src/styles.css';
import './local.css';

const recent='mdbase-blood-editor:last';
function remember(name){try{localStorage.setItem(recent,name);}catch{}}
function attach(model){
  let current=true;
  const {host,client,name}=model;
  const connection={id:host.collection,displayName:name,records:client,files:client.files,
    generation:crypto.randomUUID(),isCurrent:()=>current};
  // "unsynced" is the application's on-device mode. The ordered log and
  // the device both live in this browser. There is no remote account here.
  const snapshot={phase:{kind:'unsynced',collectionId:host.collection},collections:[]};
  const gateway=new NativeEditorGateway({getSnapshot:()=>snapshot},connection);
  return {...model,gateway,async dispose(){
    current=false;
    gateway.dispose();
    await model.close();
  }};
}

function Editor({library,initial}){
  const [active,setActive]=useState(initial);
  useEffect(()=>{
    document.title=active.name+' · mdbase Editor';
    remember(active.name);
    rememberSelection('editor',active.name);
    return ()=>void active.dispose();
  },[active]);
  const switchTo=useCallback(async name=>{
    const next=await library.open(name);
    try{setActive(attach(next));}
    catch(error){await next.close();throw error;}
  },[library]);
  const switcher=useCallback(beforeLeave=>
    <Library active={active} library={library} beforeLeave={beforeLeave} switchTo={switchTo} otherApp={otherApplication('tasknotes')}/>,[active,library,switchTo]);
  return <App key={active.peer.device} gateway={active.gateway} collectionSwitcher={switcher}/>;
}
async function start(){
  const binary=document.getElementById('blood-wasm');
  const source=binary.textContent;
  binary.remove();
  const raw=Uint8Array.fromBase64?Uint8Array.fromBase64(source):Uint8Array.from(atob(source),s=>s.charCodeAt(0));
  const library=await openLibrary(raw);
  const rows=await library.list();
  let latest;
  try{latest=localStorage.getItem(recent);}catch{}
  if(requestedCollection)latest=requestedCollection;
  if(!rows.length){
    const now=Date.now();
    const dates=Object.fromEntries(Object.keys(starter).map((path,i)=>[path,now-i*43200000]));
    latest=await library.create('Field notes',starter,dates);
  }else if(!rows.some(row=>row.label===latest))latest=rows[0].label;
  const [model]=await Promise.all([library.open(latest),noteWriter.preload()]);
  const initial=attach(model);
  createRoot(document.getElementById('root')).render(
    <LocaleProvider runtime={editorLocaleRuntime}>
      <AppErrorBoundary product="mdbase Editor">
        <Suspense fallback={<main className="blood-loading">Opening notes…</main>}>
          <Editor library={library} initial={initial}/>
        </Suspense>
      </AppErrorBoundary>
    </LocaleProvider>);
}
start().catch(error=>{
  console.error('Cannot start the local Editor',error);
  document.getElementById('root').textContent='Unable to open the local collection. '+message(error);
});
