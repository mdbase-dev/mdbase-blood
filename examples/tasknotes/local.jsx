import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import '@fontsource/azeret-mono/500.css';
import {createRoot} from 'react-dom/client';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {AppI18nProvider} from './src/i18n/app-provider';
import {FeedbackRoot} from './src/app/feedback-root';
import {AppErrorBoundary} from './src/components/app-error-boundary';
import {OpenedCollection} from './src/app/opened-collection';
import {NextTaskRepository} from './src/storage/next-repository';
import {navigationViewScope,writeNavigationViewKeys,SCRATCHPAD_NAVIGATION_KEY,SEARCH_NAVIGATION_KEY} from './src/app/navigation-views';
import {saveBeforeReload} from './src/pwa/reload';
import {openWasmSession} from './lib/session.mjs';
import {replicaFactory} from './lib/replica-session.mjs';
import {wasmEngine} from './lib/engine.mjs';
import {openSdkHost,MemoryFileStore} from './lib/sdk.mjs';
import {openLibrary} from './host/editor/library.mjs';
import {Library,message} from './host/editor/chooser.jsx';
import {otherApplication,requestedCollection,rememberSelection} from './host/editor/handoff.mjs';
import {Navigation} from './switcher.jsx';
import {plans,install,empty,required,board,source} from './starter.mjs';
import './src/styles.css';
import './src/people.css';
import './src/accessibility.css';
import './host/editor/local.css';
import './tasknotes.css';

const last='mdbase-blood-tasknotes:last';
const repository=({client,name})=>new NextTaskRepository(client,name,'blood-local',{clientOwnership:'borrowed'});

function day(n=0){
  const date=new Date();
  date.setDate(date.getDate()+n);
  return [date.getFullYear(),date.getMonth()+1,date.getDate()].map(v=>(''+v).padStart(2,'0')).join('-');
}

// Construct a complete collection in memory. Publish its checked log only
// after every provision and optional sample write has been confirmed.
async function createCollection(library,module,name,samples=false){
  const sessions=replicaFactory((files,options)=>openWasmSession(module,files,options));
  const config={collection:sdk.uuidv7(),initial:{files:empty}};
  const peer=await sessions.openReplica({...config,device:sdk.uuidv7()});
  let log,host,client,tasks;
  try{
    log=await sessions.openReplicaLog(config);
    host=await openSdkHost(sdk,await wasmEngine(module),peer,{log,files:new MemoryFileStore()});
    client=await host.client();
    await install(client);
    if(samples){
      tasks=repository({client,name});
      await tasks.initialize();
      const rows=[
        ['Check the gauge at the lower crossing',0,'high','Photograph the mark before taking a reading.'],
        ['Print maps for the walk',0,'normal','Mark both entrances and the nearest water point.'],
        ['Return the field recorder',1,'normal','Leave the spare batteries in the case.'],
        ['Catalogue the gum tree photographs',3,'low','Start with the trees on the inside of the bend.'],
        ['Send the water samples to the lab',6,'high','Include the date and time of each sample.'],
      ];
      for(const [title,when,priority,body] of rows)await tasks.create({title,due:day(when),priority,body});
      await tasks.createViewSource({path:board,document:source});
    }
    await host.sync({rounds:4096});
    if(peer.pending||peer.head.hash!==log.head.hash)throw Error('Cannot publish an unfinished collection.');
    const created=await library.fromLog(name,await log.serialize());
    if(samples){
      // Pin the sample view for this newly generated collection only.
      const boardView=(await tasks.listViews()).find(d=>d.source.path===board)?.views[0];
      const scope=navigationViewScope(await tasks.collectionInfo());
      if(boardView)try{
        writeNavigationViewKeys(localStorage,scope,[boardView.key,SCRATCHPAD_NAVIGATION_KEY,SEARCH_NAVIGATION_KEY]);
      }catch{}
    }
    return created;
  }finally{
    await tasks?.dispose();
    await client?.close();await host?.close();await peer.close();await log?.close();
  }
}

async function open(library,name){
  const model=await library.open(name);
  try{
    const reviewed=await plans(model);
    return {...model,reviewed};
  }catch(error){await model.close();throw error;}
}
function Workspace({active,library,create,switchTo}){
  const [ready,setReady]=useState(()=>active.reviewed.every(p=>p.status==='current'));
  const [failure,setFailure]=useState('');
  const [saving,setSaving]=useState(false);
  const menu=useRef(null);
  const show=useCallback(()=>menu.current?.(),[]);
  const beforeLeave=useCallback(async()=>{await saveBeforeReload();return true;},[]);
  const navigation=useMemo(()=>({show,active}),[active,show]);
  const actions=useMemo(()=>({changeCollection:show,reauthorizeCurrentCollection:show,collectionUi:null}),[show]);
  const tasks=useMemo(()=>ready?repository(active):null,[active,ready]);
  useEffect(()=>{
    document.title=active.name+' · TaskNotes';
    try{localStorage.setItem(last,active.name);}catch{}
    rememberSelection('tasknotes',active.name);
    return ()=>void active.close();
  },[active]);
  useEffect(()=>()=>{if(tasks)void tasks.dispose();},[tasks]);
  const browser=<Library active={active} library={library} create={create} switchTo={switchTo}
    beforeLeave={beforeLeave} otherApp={otherApplication('editor')}
    trigger={ready?(onOpen=>{menu.current=onOpen;return null;}):undefined}/>;
  if(tasks)return <Navigation.Provider value={navigation}>
    {browser}
    <OpenedCollection repository={tasks} actions={actions}/>
  </Navigation.Provider>;
  const blocked=active.reviewed.some(p=>!p.canApply&&p.status!=='current');
  async function apply(event){
    event.preventDefault();
    if(saving||blocked)return;
    setSaving(true);
    try{
      await install(active.client,active.reviewed);
      await active.host.sync();
      setReady(true);
    }catch(error){
      setFailure(message(error)+' Reopen this collection to review its current state.');
    }finally{setSaving(false);}
  }
  return <form onSubmit={apply} className="blood-setup">
    <h1>Use TaskNotes in this collection</h1>
    {browser}
    <p>Review these type packs before adding them to the local copy. Each pack is saved separately. You can download a backup from the collection menu.</p>
    <ul>{required.map(({manifest},i)=><li key={manifest.id}>{manifest.name}<span>{active.reviewed[i].status}</span></li>)}</ul>
    {blocked&&<p role="alert">An existing definition needs review. No changes have been made.</p>}
    {failure&&<p role="alert">{failure}</p>}
    {!blocked&&<button type="submit" disabled={saving||!!failure}>{saving?'Setting up…':'Apply reviewed packs'}</button>}
  </form>;
}
function Local({library,initial,create}){
  const [active,setActive]=useState(initial);
  const switchTo=useCallback(async name=>{
    const model=await open(library,name);
    if(location.hash)history.replaceState(null,'',location.href.split('#')[0]);
    setActive(model);
  },[library]);
  return <Workspace key={active.peer.device} {...{library,active,create,switchTo}}/>;
}
async function start(){
  const binary=document.getElementById('blood-wasm');
  const text=binary.textContent;
  binary.remove();
  const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(text):Uint8Array.from(atob(text),x=>x.charCodeAt(0));
  const module=await WebAssembly.compile(bytes);
  const library=await openLibrary(module);
  const create=name=>createCollection(library,module,name);
  const rows=await library.list();
  let selected=requestedCollection;
  if(!selected)try{selected=localStorage.getItem(last);}catch{}
  if(!rows.some(row=>row.label===selected)){
    const existing=rows.find(row=>row.label.toLowerCase()==='fieldwork');
    selected=existing?.label??await createCollection(library,module,'Fieldwork',true);
  }
  const initial=await open(library,selected);
  createRoot(document.getElementById('root')).render(
    <AppI18nProvider>
      <FeedbackRoot>
        <AppErrorBoundary><Local {...{library,initial,create}}/></AppErrorBoundary>
      </FeedbackRoot>
    </AppI18nProvider>);
}
start().catch(error=>{
  console.error('Cannot start local TaskNotes',error);
  document.getElementById('root').textContent='Unable to open TaskNotes. '+message(error);
});
