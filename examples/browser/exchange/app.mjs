const $=id=>document.getElementById(id);
function el(tag,text,cls){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
const icons={
  archive:'M3 5h18v4H3zM5 9v11h14V9m-9 5h4',help:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9a3 3 0 1 1 5 2.2c-1.3 1-2 1.2-2 2.8m0 3v.1',
  restart:'M3 4v6h6M3 10a9 9 0 1 1 .6 7',refresh:'M19 7a8 8 0 1 0 1 8m0-12v6h-6',
  turn:'M3 5v9a3 3 0 0 0 3 3h14m-5-5 5 5-5 5M8 3h9v5H8z',
  split:'M8 5H3v5m18 0V5h-5M3 5l9 9v7m9-16-9 9',
  pencil:'m14 5 5 5m-16 11 5-1 13-13q1-1 0-2l-2-2q-1-1-2 0L4 16Z',
  plus:'M5 12h14m-7-7v14',close:'M6 6l12 12m0-12L6 18',
  file:'M5 3h9l5 5v13H5ZM14 3v6h5m-11 4h7m-7 4h5',link:'m10 13 4-4M9 7l3-3a5 5 0 1 1 7 7l-3 3m-7-4-4 4a4.5 4.5 0 0 0 6 7l4-4',
  layers:'m2 7 10-5 10 5-10 5Zm0 5 10 5 10-5M2 17l10 5 10-5',sync:'M3 8h17l-4-4m5 12H4l4 4',
  code:'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  field:'M1.5 19 9 5l5 9 3-5.5L23 19H1.5Zm4-7 3 1.3 2-2.4 2 1M19 4a1.8 1.8 0 1 1-3.6 0A1.8 1.8 0 0 1 19 4Z',
  desk:'M3 4h18v13H3ZM7 21h10m-5-4v4M3 14h18'
};
function svg(tag,attrs){
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,val] of Object.entries(attrs))node.setAttribute(key,val);
  return node;
}
function icon(key){
  const node=svg('svg',{class:'glyph','aria-hidden':true,viewBox:'0 0 24 24'});
  node.append(svg('path',{d:icons[key]}));
  return node;
}
for(const [cx,cy,angle,aspect,max] of [[338,37,-.38,1.47,14],[83,162,-.16,1.68,12]]){
  for(let j=0;j<max;j++){
    let d='';
    for(let i=0;i<152;i++){
      const t=Math.PI*i/76;
      const r=(6+j*6.8)*(1+.16*Math.sin(3*t+j*.058)+.075*Math.cos(5*t+cy)+.042*Math.sin(7*t-j*.013));
      const u=r*aspect*Math.cos(t),v=r*Math.sin(t);
      const x=cx+u*Math.cos(angle)-v*Math.sin(angle),y=cy+u*Math.sin(angle)+v*Math.cos(angle);
      d+=(i?'L':'M')+x.toFixed(1)+' '+y.toFixed(1);
    }
    $('contours').append(svg('path',{d:d+'Z','stroke-width':j%5===0?1.15:.72}));
  }
}
const names=['field','desk'],labels={field:'Field',desk:'Desk',log:'Shared log'};
const label=name=>Object.hasOwn(labels,name)?labels[name]:name;
const short=hash=>hash.replace(/^sha256:/,'').slice(0,10);
const number=(n,suffix)=>n+' '+suffix+(n===1?'':'s');
const modal=$('modal'),inside=$('inside');
const controls={},dirty=new Set();
let busy=false,failed=false,view;
function button(text,fn,cls,glyph){
  const b=el('button',text,cls);
  b.type='button';
  if(glyph)b.prepend(icon(glyph));
  b.onclick=fn;
  return b;
}
function show(title,...items){
  $('modal-title').textContent=title;
  inside.replaceChildren(...items);
  if(!modal.open)modal.showModal();
}
function cancel(){modal.close();}
$('dismiss').onclick=cancel;
function source(name){
  show(label(name)+' · '+view[name].path,
    el('p','Last queued or synced Markdown on this device. Local drafts appear here after you queue them.'),
    el('pre',view[name].document));
}
function rename(name){
  const input=el('input');
  input.type='text';input.value=view[name].path.split('/').at(-1).replace(/\.md$/i,'');
  input.maxLength=90;input.required=true;input.autocomplete='off';input.id='filename';
  const field=el('label','New name in Tasks');
  field.append(input);
  const form=el('form'),action=el('div',undefined,'action');
  const submit=el('button','Queue rename','primary');
  action.append(button('Cancel',cancel),submit);
  form.append(field,el('p','The file keeps its .md extension. Blood also updates the link in Itinerary.md.'),action);
  form.onsubmit=event=>{event.preventDefault();cancel();act('rename',{name,filename:input.value});};
  show('Rename on '+label(name),form);
  input.focus();input.select();
}
function draft(name){
  const c=controls[name];
  return {title:c.title.value,body:c.body.value,status:c.done.checked?'done':'open'};
}
function updateDraft(name){
  const d=draft(name),v=view[name];
  const changed=d.title!==v.title||d.body!==v.body||d.status!==v.status;
  if(changed)dirty.add(name);else dirty.delete(name);
  lock();
}
function build(name){
  const root=$('copy').content.firstElementChild.cloneNode(true);
  root.id=name;root.setAttribute('aria-label',label(name)+' editor');
  const get=selector=>root.querySelector(selector);
  const c=controls[name]={root,title:get('.title'),body:get('.body'),done:get('.done input'),
    save:get('.enqueue'),cancel:get('.cancel'),sync:get('.exchange'),rename:get('.rename'),source:get('.source'),
    badge:get('.badge'),seq:get('.seq'),path:get('.path'),link:get('.link code'),text:get('.link pre'),refused:get('.refused')};
  get('h2').textContent=label(name);
  get('.emblem').append(icon(name));
  for(const field of [c.title,c.body,c.done])field.oninput=()=>updateDraft(name);
  c.save.onclick=()=>act('save',{name,doc:draft(name)});
  c.cancel.onclick=()=>{dirty.delete(name);paint(name);lock();info('');c.title.focus();};
  c.rename.onclick=()=>rename(name);
  c.sync.textContent='Sync '+name;
  c.sync.onclick=()=>sync(name);
  c.source.onclick=()=>source(name);
  root.addEventListener('keydown',e=>{
    if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){
      e.preventDefault();if(!c.save.disabled)c.save.click();
    }
  });
  $('peers').append(root);
}
names.forEach(build);
for(const node of document.querySelectorAll('[data-icon]')){
  if(node.tagName==='BUTTON'&&node.textContent&&!node.title)node.title=node.textContent;
  node.prepend(icon(node.dataset.icon));
}
window.addEventListener('beforeunload',event=>{
  if(dirty.size){event.preventDefault();event.returnValue='';}
});

function paint(name){
  const c=controls[name],v=view[name];
  if(!dirty.has(name)){
    c.title.value=v.title;c.body.value=v.body;c.done.checked=v.status==='done';
  }
  c.seq.textContent=v.head.seq?'Confirmed #'+v.head.seq:'Starting copy';
  c.path.textContent=v.path;c.path.title=v.path;
  c.link.textContent=v.backlink.match(/\[\[.*?\]\]/)?.[0]??'View source';
  c.text.textContent=v.backlink;
  c.refused.replaceChildren();
  if(v.deferred.length)c.refused.append(el('p',number(v.deferred.length,'change')+' awaiting review on sync.'));
  for(const item of v.refused){
    const details=el('details');
    details.append(el('summary','Rejected change · '+item.reason),el('pre',item.request));
    c.refused.append(details);
  }
  c.refused.hidden=!c.refused.childElementCount;
}
function lock(){
  document.body.setAttribute('aria-busy',String(busy));
  const stop=busy||failed||!view;
  const queued=view?.field.pending+view?.desk.pending;
  const armed=$('drop').checked;
  for(const name of names){
    const c=controls[name],v=view?.[name],changed=dirty.has(name);
    c.title.readOnly=c.body.readOnly=c.done.disabled=stop;
    c.save.disabled=stop||!changed;
    c.cancel.disabled=busy||!changed;
    c.rename.disabled=stop||changed;
    c.source.disabled=stop;
    c.sync.disabled=stop||changed||(armed&&!v.pending)||(!v.pending&&v.head.seq===view.head.seq);
    if(v){
      const behind=view.head.seq-v.head.seq;
      c.badge.textContent=changed?'Local draft':v.pending?v.pending+' queued':behind?behind+' behind':'Up to date';
      c.badge.classList.toggle('active',!!(changed||v.pending||behind));
    }
  }
  $('drop').disabled=stop;
  $('both').disabled=stop||dirty.size>0||view.together||(armed&&!queued);
  $('move').disabled=$('titles').disabled=stop||dirty.size>0||!view.together||view.conflicts.length>0;
  $('reload').disabled=stop||dirty.size>0;
  $('reset').disabled=stop;
  $('files').disabled=stop;
  for(const item of $('resolution').querySelectorAll('button,input'))item.disabled=stop||dirty.size>0||!view.together;
}
function sideText(side){
  if(typeof side?.text==='string')return side.text;
  if(typeof side?.value==='string')return side.value;
  return '(missing)';
}
function review(){
  const root=$('resolution');
  root.hidden=!view.conflicts.length;
  root.replaceChildren();
  if(root.hidden)return;
  const first=view.conflicts[0];
  const group=view.conflicts.filter(item=>item.mutation===first.mutation&&item.conflict.id===first.conflict.id);
  const suffix=view.conflicts.length>group.length?' · '+number(view.conflicts.length-group.length,'more difference'):'';
  root.append(el('h2','Review entry #'+first.seq+suffix));
  if(!view.together){
    root.append(el('p','Sync both devices before reviewing the values kept by the log.'));
    return;
  }
  if(first.conflict.id!=='maps'){
    root.append(el('p','This conflict concerns another record. Export a peer archive to inspect it with the command line.'));
    return;
  }
  root.append(el('p','Choose what belongs in the task. The original versions stay in the log.'));
  const fields=[];
  for(const [index,{conflict:c}] of group.entries()){
    const set=el('fieldset'),choices=el('div',undefined,'slots');
    const field=c.kind==='body'?'body':c.field;
    set.append(el('legend',field==='body'?'Markdown body':field?field[0].toUpperCase()+field.slice(1):c.kind),el('pre','Before · '+sideText(c.base)));
    const current=['body','title','status'].includes(field)?view.field[field]:'(no change)';
    const sides=[['current','Keep current',current],['lost','Use incoming',sideText(c.lost)]];
    if(sideText(c.kept)!==current)sides.push(['kept','Use earlier',sideText(c.kept)]);
    choices.classList.toggle('two',sides.length===2);
    for(const [key,title,text] of sides){
      const radio=el('input'),option=el('label'),caption=el('span',title);
      radio.type='radio';radio.name='side'+index;radio.value=key;radio.checked=key==='current';
      caption.prepend(radio);
      option.append(caption,el('pre',text));choices.append(option);
    }
    set.append(choices);fields.push(set);root.append(set);
  }
  const resolve=button('Save resolution & sync',()=>act('resolve',{
    mutation:first.mutation,choices:fields.map(set=>set.querySelector('input:checked').value),
  }),'primary','sync');
  resolve.id='resolve';root.append(resolve);
}
function render(){
  $('saved').textContent='Saved in this browser';
  $('saved').classList.add('ready');
  $('depth').textContent=view.head.seq===1?'1 entry':view.head.seq+' entries';
  const queued=view.field.pending+view.desk.pending;
  $('network').textContent=view.conflicts.length?'Review needed':view.together?'Both up to date':
    queued?queued+' queued':'Sync needed';
  $('network').parentElement.classList.toggle('waiting',!view.together||!!view.conflicts.length);
  names.forEach(paint);review();
  $('fingerprint').textContent='Head · '+short(view.head.hash);
  $('fingerprint').title=view.head.hash;
  $('entries').replaceChildren();
  $('empty').hidden=!!view.history.length;
  for(const item of view.history){
    const row=el('li'),code=el('code',short(item.hash));
    code.title=item.hash;
    row.append(el('code','#'+item.seq),el('span',label(item.device),'device'),el('span',item.verb),code);
    $('entries').append(row);
  }
}
function warn(text){
  $('warning').hidden=!text;$('warning').textContent=text;
  if(!text)return;
  $('notice').textContent='';
  if(failed)$('warning').append(button('Reload page',()=>location.reload()));
  $('warning').focus({preventScroll:true});
  $('warning').scrollIntoView({block:'nearest'});
}
function info(text){
  warn('');
  $('notice').textContent=text;
  if(text)$('notice').scrollIntoView({block:'nearest'});
}
const explanations={
  missing_title:'The task needs a title. Your draft is still here.',
  invalid_filename:'Enter a simple filename without a folder or special characters.',
  empty_queue:'Queue a change before dropping its reply.',
  unchanged:'This device already has that version.',
  needs_sync:'Sync both devices and finish any outstanding review first.',
  invalid_archive:'The archive failed its integrity check.',
  too_many:'This example accepts up to 64 new entries in one import.',
  wrong_collection:'Choose a log exported from the same Creek survey collection.',
  wrong_endpoint:'Choose a shared log, not a device archive.',
  diverged:'The selected log does not extend this history.',
  concurrent_modification:'Another tab changed this copy. Copy any unsaved text, discard the draft, then refresh. If the workspace was reset, reload the page.',
  not_found:'Another tab removed this workspace. Copy any drafts before reloading.',
  QuotaExceededError:'The browser could not store this change. Check the queues and export your saved work.',
  unavailable:'Browser storage is unavailable. Open the file in a browser with WebAssembly and IndexedDB enabled.'
};
function report(kind,args,result){
  switch(kind){
    case 'scenario':return args.example==='move'?'Field edited the title. Desk renamed the file. Sync both to merge them.':
      'Both devices changed the same title. Sync both to compare the two versions.';
    case 'sync':
      if(result?.lost)return 'The log saved the change, but the device missed the reply. Reload or sync again to recover.';
      if(view.conflicts.length)return 'The log retained both versions for review.';
      return view.together?'Both devices have confirmed the same log.':label(args.name)+' is synced. The other device has its own copy.';
    case 'save':case 'rename':return label(args.name)+' saved the change locally. Sync to share it.';
    case 'resolve':return 'Resolution recorded. Both devices now show the selected values.';
    case 'import':return result.appended?(result.appended===1?'1 new entry':result.appended+' new entries')+' added. Sync to apply the log to both devices.':'That log is already current.';
    case 'reset':return 'New survey ready.';
    case 'refresh':return 'Loaded the latest saved copies.';
    default:return '';
  }
}

let count=0,pending;
const workerUrl=URL.createObjectURL(new Blob([$('worker').textContent],{type:'text/javascript'}));
const worker=new Worker(workerUrl,{name:'mdbase-exchange'});
function send(kind,args,transfer=[]){
  return new Promise((resolve,reject)=>{
    pending={resolve,reject,id:++count};
    worker.postMessage({id:count,kind,args},transfer);
  });
}
worker.onmessage=({data})=>{if(pending?.id===data.id){pending.resolve(data);pending=undefined;}};
worker.onerror=event=>{
  const message=event.message||'The local worker stopped. Reload to reopen the last saved state.';
  if(pending)pending.reject(Error(message));
  else{failed=true;warn(message);lock();}
};
async function act(kind,args={},transfer){
  if(busy||failed)return;
  busy=true;lock();warn('');
  document.body.classList.toggle('running',kind==='sync');
  try{
    const {state,result,code,error,fatal}=await send(kind,{...args,at:view?.at},transfer);
    if(!error){
      if(kind==='save')dirty.delete(args.name);
      if(kind==='reset'){dirty.clear();$('drop').checked=false;}
      if(result?.lost)$('drop').checked=false;
    }
    if(state){view=state;render();}
    if(fatal){failed=true;worker.terminate();$('saved').textContent='Storage paused';}
    if(error){warn(Object.hasOwn(explanations,code)?explanations[code]:error);return;}
    if(kind==='export')download(args.name,result.text);
    if(!modal.open)info(report(kind,args,result));
  }catch(e){
    failed=true;warn(e.message);
  }finally{
    busy=false;document.body.classList.remove('running');lock();
  }
}
function sync(name){return act('sync',{name,drop:$('drop').checked});}
$('drop').onchange=()=>{
  lock();info($('drop').checked?'The next accepted write will lose its reply. The queued change stays on the device.':'');
};
$('both').onclick=()=>sync('both');
for(const example of ['move','titles'])$(example).onclick=()=>act('scenario',{example});
$('reload').onclick=()=>act('refresh');
$('reset').onclick=()=>{
  const action=el('div',undefined,'action');
  const reset=button('Reset survey',()=>{cancel();act('reset');},'danger');
  action.append(button('Cancel',cancel),reset);
  show('Start again?',el('p','Remove both saved copies, any drafts and the shared log from this browser. Download the archives first if you want to keep them.'),action);
};
function download(name,text){
  const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));
  const link=el('a');
  link.download='creek-'+name+'.json';link.href=url;
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
$('files').onclick=()=>{
  const downloads=el('div',undefined,'archives');
  for(const name of [...names,'log']){
    const item=button(label(name),()=>act('export',{name}),undefined,'download');
    item.id='export-'+name;downloads.append(item);
  }
  const input=el('input');
  input.type='file';input.accept='application/json,.json';input.id='load';
  input.disabled=!!dirty.size;
  const field=el('label','Load an extended log');field.append(input);
  input.onchange=async()=>{
    const file=input.files[0];
    if(!file)return;
    cancel();
    try{
      if(file.size>12*1024*1024)throw Error('The example accepts files up to 12 MiB.');
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      await act('import',{text});
    }catch(e){warn(e.message);}
  };
  show('Portable archives',el('p','Export saved edits, including queued changes. Each JSON file contains plain text and the history required to replay it. Unqueued drafts stay in the editor.'),
    downloads,el('h3','Return from a native client'),el('p','Only load a trusted shared log that continues this history. Up to 64 new entries can be added at once. Sync afterwards to update both devices.'),
    ...(dirty.size?[el('p','Queue or discard your drafts to load a log.')]:[]),field);
};
$('about').onclick=()=>show('How this works',
  el('p','Field and Desk are separate Blood replicas. Each edits a typed Markdown task. Rename the file to see its link change in Itinerary.md.'),
  el('p','Queue edit saves on one device. Ctrl or ⌘ + Enter does the same. Sync one device to send and receive its changes. Sync both checks Field, Desk, then Field again.'),
  el('p','Drop next reply interrupts sync after a successful write. Refresh reads this browser’s storage. Sync again to recover the receipt without adding another entry.'),
  el('p','The log shows the latest 20 entries. Archives include the entire history. This local demonstration uses no network, accounts or encryption. Clearing browser data can erase your copies.'),
  el('p','Some browsers isolate each file URL. Keep the page in one place and export anything you need to keep.'),
  button('Licenses',()=>show('Licenses',el('pre',$('licenses').textContent))));
lock();
const bytes=Uint8Array.from(atob($('wasm').textContent),c=>c.charCodeAt(0));
const samples=JSON.parse($('samples').textContent);
for(const id of ['wasm','samples','worker'])$(id).remove();
await act('init',{bytes,samples},[bytes.buffer]);
URL.revokeObjectURL(workerUrl);
