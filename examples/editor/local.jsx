import {createRoot} from 'react-dom/client';
import {createPortal} from 'react-dom';
import {Suspense,useCallback,useEffect,useRef,useState} from 'react';
import {App} from './src/App';
import {AppErrorBoundary} from './src/AppErrorBoundary';
import {NativeEditorGateway} from './src/native-gateway';
import {noteWriter} from './src/workspace-chunks';
import {editorLocaleRuntime} from './src/i18n/runtime';
import {LocaleProvider} from '@mdbase-dev/i18n/react';
import {inspectFolder,openLibrary} from './library.mjs';
import {starter} from './starter.mjs';
import {maxBackupBytes} from '../../lib/backup.mjs';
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
const formatNumber=new Intl.NumberFormat();
const pretty=n=>formatNumber.format(n);
const total=(n,unit)=>pretty(n)+' '+unit+(n===1?'':'s');
const inputData=async file=>/\.json$/i.test(file.name)?file.text():new Uint8Array(await file.arrayBuffer());
const size=n=>n>=1048576?(n/1048576).toFixed(1)+' MiB':Math.max(1,Math.ceil(n/1024))+' KiB';
function message(error){
  if(error?.code==='stale_version'||error?.code==='stale'||error?.code==='concurrent_modification')return 'Another tab changed this collection. Keep a copy of unsaved text before reloading.';
  if(error?.code==='diverged')return 'This history is older or has different changes. Open a copy to compare it.';
  if(error?.code==='missing_attachment')return 'An earlier attachment is missing. You can still download the current folder.';
  if(error?.code==='backup_too_large')return 'A full backup can include up to 64 MiB each of history and attachment data.';
  if(['invalid_backup','backup_mismatch','content_mismatch'].includes(error?.code))return 'This backup is incomplete or damaged.';
  return error?.message||error?.code||'The local collection could not be opened.';
}
function remember(name){try{localStorage.setItem(recent,name);}catch{}}
function download(file,content,type){
  const link=document.createElement('a');
  const url=URL.createObjectURL(new Blob([content],{type}));
  link.href=url;
  link.download=file;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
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

function Arrow({down=false}){
  return <svg width="15" height="15" fill="none" viewBox="0 0 16 16" aria-hidden="true">
    <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d={down?'m4 6 4 4 4-4':'M4 8h8m-4-4 4 4-4 4'}/>
  </svg>;
}
function Library({library,active,beforeLeave,switchTo}){
  const dialog=useRef(null);
  const [rows,setRows]=useState([]);
  const [counts,setCounts]=useState(null);
  const [mode,setMode]=useState('menu');
  const [name,setName]=useState('');
  const [input,setInput]=useState(null);
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const [failure,setFailure]=useState('');
  const [review,setReview]=useState(null);

  async function run(label,job){
    if(busy)return;
    setFailure('');setNotice('');setBusy(label);
    try{await job();}catch(error){setFailure(message(error));}
    finally{setBusy('');}
  }
  const show=useCallback(async()=>{
    if(!dialog.current||dialog.current.open)return;
    setMode('menu');setFailure('');setNotice('');setInput(null);setReview(null);
    dialog.current.showModal();
    try{
      const [data,view]=await Promise.all([library.list(),active.peer.view()]);
      setRows(data);
      setCounts({notes:Object.keys(view.visible.ids).length,files:Object.keys(view.visible.objects??{}).length,
        seq:view.head.seq,pending:view.pending});
    }catch(error){setFailure(message(error));}
  },[active,library]);
  useEffect(()=>{
    function shortcut(event){
      if(event.key.toLowerCase()==='l'&&event.altKey&&event.shiftKey){
        event.preventDefault();void show();
      }
    }
    document.addEventListener('keydown',shortcut);
    return ()=>document.removeEventListener('keydown',shortcut);
  },[show]);
  async function flush(){
    // Let Editor show its own discard or recovery prompt above the note.
    const allowed=beforeLeave('switch');
    if(allowed===true)return true;
    dialog.current?.close();
    try{
      if(!await allowed)return false;
    }catch(error){dialog.current?.showModal();throw error;}
    if(!dialog.current)return false;
    dialog.current.showModal();
    return true;
  }
  const select=next=>run('Opening collection…',async()=>{
    if(await flush())await switchTo(next);
  });
  function start(kind){
    setMode(kind);setName('');setFailure('');setNotice('');setInput(null);setReview(null);
  }
  function chooseFolder(event){
    const files=Array.from(event.target.files);
    setInput(null);setFailure('');
    if(!files.length)return;
    try{
      const plan=inspectFolder(files);
      setInput(plan);
      setName(files[0].webkitRelativePath.split('/')[0]);
    }catch(error){setFailure(message(error));}
  }
  function chooseLog(event){
    const file=event.target.files[0];
    setInput(null);setFailure('');
    if(!file)return;
    setReview(null);
    const plain=/\.json$/i.test(file.name);
    if(file.size>(plain?64*1024*1024:maxBackupBytes)){setFailure('This file exceeds the local import limit.');return;}
    setInput(file);
    setName(file.name.replace(/(?:\.blood)?\.json$|\.blood$/i,'')+' copy');
  }
  function submit(event){
    event.preventDefault();
    run(mode==='new'?'Creating collection…':'Checking files…',async()=>{
      if(!await flush())return;
      if(mode==='update'){
        if(!review){setReview(await active.review(await inputData(input)));return;}
        try{await review.apply();}catch(error){setReview(null);throw error;}
        dialog.current.close();
        return;
      }
      const next=mode==='new'?await library.create(name):mode==='folder'?
        await library.fromFolder(name,input):await library.fromLog(name,await inputData(input));
      await switchTo(next);
    });
  }
  function save(kind){
    return run('Saving open edits…',async()=>{
      if(!await flush())return;
      if(kind==='files'){
        download(active.name+'.zip',await active.folderZip(),'application/zip');
        setNotice('Prepared the current Markdown folder and attachments.');
      }else if(kind==='backup'){
        download(active.name+'.blood',await active.backup(),'application/octet-stream');
        setNotice('Prepared the full backup, including older attachments and deleted notes.');
      }else{
        download(active.name+'.blood.json',await active.history(),'application/json');
        setNotice('Prepared the complete log. Earlier versions and deleted text are included.');
      }
      const view=await active.peer.view();
      setCounts({notes:Object.keys(view.visible.ids).length,files:Object.keys(view.visible.objects??{}).length,
        seq:view.head.seq,pending:view.pending});
    });
  }
  const titles={menu:'Local collections',new:'New collection',folder:'Import a folder',log:'Open a backup or log',update:'Review incoming changes'};
  return <>
    <button type="button" data-blood-library="" className="blood-choose mdbase-collections-trigger" onClick={show}
      aria-haspopup="dialog" title="Local collections  ·  Alt + Shift + L" aria-label={'Local collections, '+active.name}>
      <span>{active.name}</span><Arrow down/>
    </button>
    {createPortal(<dialog ref={dialog} className="blood-library" aria-labelledby="library-heading"
      onCancel={event=>{if(busy)event.preventDefault();}}>
      <header><h2 id="library-heading">{titles[mode]}</h2>
        <button className="blood-close" type="button" aria-label="Close local collections" disabled={!!busy} onClick={()=>dialog.current.close()}>×</button></header>
      {mode==='menu'?<>
        <p>Saved in this browser. Download a copy before clearing browser storage.</p>
        <div className="blood-books" role="list" aria-label="Collections">
          {rows.map(row=><div role="listitem" key={row.id}><button type="button" disabled={!!busy} aria-current={row.label===active.name?'true':undefined}
            onClick={()=>row.label===active.name?dialog.current.close():select(row.label)}>
            <span>{row.label}</span><small>{row.label===active.name?'Open':size(row.bytes)}</small>
          </button></div>)}
        </div>
        <div className="blood-buttons">
          <button disabled={!!busy} onClick={()=>start('new')}>New collection</button>
          <button disabled={!!busy} onClick={()=>start('folder')}>Import folder</button>
          <button disabled={!!busy} onClick={()=>start('log')}>Open log or backup</button>
        </div>
        <section aria-label="Export collection">
          <h3>{active.name}</h3>
          {counts&&<p>{total(counts.notes,'note')} · {total(counts.files,'attachment')} · {total(counts.seq,'change')}{counts.pending?' · '+counts.pending+' pending':''}</p>}
          <button className="blood-export" disabled={!!busy} onClick={()=>save('backup')}>
            <span><strong>Download full backup</strong><small>All notes, attachments and their history, including deleted copies</small></span><Arrow/>
          </button>
          <button className="blood-export" disabled={!!busy} onClick={()=>save('files')}>
            <span><strong>Download Markdown folder</strong><small>ZIP of current notes, settings and attachments</small></span><Arrow/>
          </button>
          <button className="blood-export" disabled={!!busy} onClick={()=>save('log')}>
            <span><strong>Download Blood log</strong><small>Full text history, including deleted notes. Attachment bytes are separate.</small></span><Arrow/>
          </button>
          <button className="blood-export" disabled={!!busy} onClick={()=>start('update')}>
            <span><strong>Apply updates</strong><small>Review a newer backup or log from another device</small></span><Arrow/>
          </button>
        </section>
      </>:<form onSubmit={submit}>
        {mode==='folder'&&<>
          <p>Copy a folder into this browser. Your original files stay untouched. Hidden folders and dotfiles are skipped.</p>
          <input aria-label="Choose folder" type="file" multiple webkitdirectory="" onChange={chooseFolder}/>
          {input&&<p>{pretty(input.selected.length)} files · {size(input.total)} · {pretty(input.ignored)} skipped</p>}
        </>}
        {(mode==='log'||mode==='update')&&<>
          <p>{mode==='log'?'Open a separate copy. A full backup carries its attachments. A JSON log needs their bytes in this browser.':
            'Choose a file that continues the exact history of '+active.name+'. You can review the changes first.'}</p>
          <input aria-label="Choose Blood log or backup" type="file" accept=".json,.blood" disabled={!!busy} onChange={chooseLog}/>
          {mode==='update'&&review&&<>
            <p>{total(review.added,'new change')} · {total(review.changes.length,'affected path')}</p>
            <ul className="blood-paths">{review.changes.map(({path,kind})=><li key={path}><span>{kind}</span> {path}</li>)}</ul>
          </>}
        </>}
        {mode!=='update'&&<label>Collection name<input maxLength="78" autoComplete="off" required type="text" value={name} onChange={e=>setName(e.target.value)}/></label>}
        <div className="blood-buttons">
          <button type="button" onClick={()=>start('menu')} disabled={!!busy}>Back</button>
          <button type="submit" disabled={!!busy||(mode!=='update'&&!name.trim())||(mode!=='new'&&!input)}>{mode==='new'?'Create':mode==='update'?(review?'Apply changes':'Review changes'):'Import copy'}</button>
        </div>
      </form>}
      {(busy||notice)&&<p role="status">{busy||notice}</p>}
      {failure&&<p role="alert">{failure}</p>}
      <footer>Blood · WebAssembly &nbsp; / &nbsp; IndexedDB</footer>
    </dialog>,document.body)}
  </>;
}

function Editor({library,initial}){
  const [active,setActive]=useState(initial);
  useEffect(()=>{
    document.title=active.name+' · mdbase Editor';
    remember(active.name);
    return ()=>void active.dispose();
  },[active]);
  const switchTo=useCallback(async name=>{
    const next=await library.open(name);
    try{setActive(attach(next));}
    catch(error){await next.close();throw error;}
  },[library]);
  const switcher=useCallback(beforeLeave=>
    <Library active={active} library={library} beforeLeave={beforeLeave} switchTo={switchTo}/>,[active,library,switchTo]);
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
