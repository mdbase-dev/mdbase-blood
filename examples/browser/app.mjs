const $ = id=>document.getElementById(id);
const el = (tag,text,cls)=>{
  const n = document.createElement(tag);
  if(text!==undefined) n.textContent = text;
  if(cls) n.className = cls;
  return n;
};
const icons = {
  undo:'M9 5 4 10l5 5 M4 10h10a6 6 0 0 1 6 6v3',
  redo:'M15 5l5 5-5 5 M20 10H10a6 6 0 0 0-6 6v3',
  check:'M20 12a8 8 0 1 1-4-7 M8 11l4 4 9-10',
  folder:'M3 18V5h6l2 3h10v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 11h18',
  download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  help:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9a3 3 0 1 1 5 2.2c-1.3 1-2 1.2-2 2.8m0 3v.1',
  chevron:'m6 9 6 6 6-6', left:'m15 5-7 7 7 7', right:'m9 5 7 7-7 7',
  columns:'M3 4h18v16H3zM9 4v16m6-16v16',
  plus:'M12 5v14M5 12h14', play:'M6 4v16l13-8Z',
  file:'M5 3h9l5 5v13H5ZM14 3v6h5m-11 4h7m-7 4h5',
  more:'M5 12a1 1 0 1 1 2 0 1 1 0 1 1-2 0M11 12a1 1 0 1 1 2 0 1 1 0 1 1-2 0M17 12a1 1 0 1 1 2 0 1 1 0 1 1-2 0',
  code:'m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  fields:'M3 5h18v14H3zM10 5v14M3 12h18',
  save:'M4 3h13l4 4v14H4ZM8 3v7h8V3M8 21v-7h9v7',
  asc:'M12 19V5m-6 6 6-6 6 6',close:'M6 6l12 12M18 6 6 18'
};
function svg(tag,attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
  return node;
}
function icon(name) {
  const result = svg('svg',{'aria-hidden':true,viewBox:'0 0 24 24',class:'glyph'});
  result.append(svg('path',{d:icons[name]}));
  return result;
}
for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
for (let k=0;k<23;k++) {
  let d = '';
  for(let i=0;i<150;i++) {
    const theta = Math.PI*i/75;
    const radius = (12+9*k) * (1+.16*Math.sin(3*theta+k*.025)+.09*Math.cos(5*theta+.25)+.046*Math.sin(8*theta));
    const x = 266+Math.cos(theta)*radius*1.17-Math.sin(theta)*radius*.3;
    const y = 74+Math.sin(theta)*radius*.76;
    d += (i?'L':'M')+x.toFixed(1)+' '+y.toFixed(1);
  }
  document.querySelector('.contours').append(svg('path',{d:d+'Z',fill:'none',stroke:'currentColor','stroke-width':.85}));
}

const modal = $('modal');
const input = $('doc');
const format = value=>value==null?'—':typeof value==='object'
  ? JSON.stringify(value,(_,v)=>typeof v==='bigint'?String(v):v) : String(value);
const compact = value=>Array.isArray(value)?value.map(format).join(', '):format(value);
const number = n=>Number(n).toLocaleString('en');
const baseName = path=>path.split('/').at(-1);
let sample, file, status, bases, view, order, lastSearch, page = 0;
let dirty = false, busy = false, changed = false, original = '', filter = '', columns = [];
let progress, issues = [], diagnostics = [], rows = [], lastMessage;
const pageSize = 50;
const presets = {
  'All notes':'',
  'Open tasks':'status == "open"',
  'Urgent':'status == "open" && priority <= 2',
  'Done':'status == "done"'
};

function message(text) {
  clearTimeout(lastMessage);
  $('toast').textContent = text;
  $('toast').hidden = false;
  lastMessage = setTimeout(()=>$('toast').hidden=true,3200);
}
function notice(id,text='') {
  $(id).textContent = text;
  $(id).hidden = !text;
}
function failed(err,area) {
  if(modal.open) notice('dialog-error',err.message);
  else if(area) notice(area,err.message);
  else message(err.message);
}
async function guard(fn,area) {
  if(busy) return;
  busy = true;
  input.readOnly = true;
  document.body.setAttribute('aria-busy','true');
  progress = setTimeout(()=>message('Working locally…'),700);
  try { await fn(); }
  catch(e) { failed(e,area); }
  finally {
    busy = false;
    input.readOnly = false;
    clearTimeout(progress);
    document.body.removeAttribute('aria-busy');
  }
}
function on(id,work,area) { $(id).onclick = ()=>guard(work,area); }
function button(text,work,cls) {
  const n = el('button',text,cls);
  n.onclick = ()=>guard(work);
  return n;
}
function dialog(title,wide=false) {
  modal.classList.toggle('wide',wide);
  modal.scrollTop=0;
  $('modal-title').textContent = title;
  $('content').replaceChildren();
  $('content').scrollTop=0;
  $('actions').replaceChildren();
  notice('dialog-error');
  if(!modal.open) modal.showModal();
  return $('content');
}
$('cancel').onclick = ()=>modal.close();
function option(title,detail,work,cls='') {
  const n = button(title,work,'option '+cls);
  if(detail) n.append(el('small',detail));
  $('content').append(n);
}
function submit(label,work,cls='') {
  $('actions').append(button('Cancel',()=>modal.close()),button(label,work,'solid '+cls));
}
function ask(title,label,value) {
  const box = dialog(title);
  const field = el('input');
  field.id = 'answer';
  field.value = value;
  field.spellcheck = false;
  const caption = el('label',label);
  caption.htmlFor = field.id;
  box.append(caption,field);
  field.onkeydown = event=>{
    if(event.key==='Enter'&&!event.isComposing) {
      event.preventDefault();
      $('actions').lastElementChild?.click();
    }
  };
  field.focus();
  field.select();
  return field;
}
function canChange() { return !dirty || confirm('Discard unsaved edits to this note?'); }
function canOpen() {
  if(status.saved) return canChange();
  return !(dirty||changed) || confirm('Replace this in-memory copy? Export it first if you want to keep changes.');
}

// The produced HTML supplies both the import-free WASM and a classic worker.
// No HTTP server, service worker, third-party scripts or network access.
const workerUrl = URL.createObjectURL(new Blob([$('worker').textContent],{type:'text/javascript'}));
const worker = new Worker(workerUrl,{name:'mdbase-blood'});
const waits = new Map();
let seq = 0;
function terminate(reason) {
  worker.terminate();
  for(const {reject,timer} of waits.values()) { clearTimeout(timer); reject(Error(reason)); }
  waits.clear();
  $('main').inert = true;
  $('startup').hidden = false;
  $('startup').replaceChildren(reason+' ',button('Reload',()=>location.reload()));
}
worker.onerror = event=>terminate(event.message || 'This browser could not start the local worker.');
worker.onmessage = ({data:{id,error,value,fatal}})=>{
  if(fatal) return terminate('The local engine stopped. Reload to start a fresh session.');
  if(!waits.has(id)) return;
  const item = waits.get(id);
  clearTimeout(item.timer);
  waits.delete(id);
  if(error) item.reject(Error(error));
  else item.resolve(value);
};
function call(kind,args={},transfer=[]) {
  return new Promise((resolve,reject)=>{
    const id = ++seq;
    const timer = setTimeout(()=>terminate('The operation exceeded 30 seconds.'),30000);
    waits.set(id,{resolve,reject,timer});
    worker.postMessage({id,kind,args},transfer);
  });
}

const heading = name=>name[0].toUpperCase()+name.slice(1).replaceAll('_',' ');
function cell(value,key) {
  const n = el('span',compact(value),'cell');
  n.title = compact(value);
  if(key==='status' && ['open','done'].includes(value)) {
    n.className = 'badge '+value;
    n.textContent = heading(value);
  }
  if(key==='priority' && Number.isInteger(value) && value>0 && value<6) {
    n.className = 'priority p'+value;
    const bars = el('b');
    bars.setAttribute('aria-hidden','true');
    for(let i=0;i<3;i++) bars.append(el('i','',i<Math.max(1,4-value)?'on':''));
    n.prepend(bars);
  }
  if(typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value)) {
    const date = new Date(value+'T00:00:00Z');
    if(!isNaN(date)) {
      n.className = 'cell date';
      n.textContent = date.toLocaleDateString('en-AU',{day:'numeric',month:'short',timeZone:'UTC'});
    }
  }
  return n;
}
function rowNode(path,values,keys) {
  const row = el('tr');
  row.dataset.path = path;
  if(file?.path===path) row.className='selected';
  row.onclick = ()=>guard(()=>choose(path));
  const title = el('td');
  const n = button('',()=>choose(path),'first');
  const label = typeof values[0]==='string' && values[0] ? values[0] : baseName(path).replace(/\.md$/i,'');
  n.title = path;
  n.append(icon('file'),el('span',label,'first-label'));
  title.append(n);
  row.append(title);
  for(let i=1;i<keys.length;i++) {
    const slot = el('td');
    slot.append(cell(values[i],keys[i]));
    row.append(slot);
  }
  return row;
}
function renderHeading(keys,sortable) {
  const tr = el('tr');
  for(const [i,key] of keys.entries()) {
    const name = key==='title' ? 'Note' : heading(key||'Value');
    const th = el('th',undefined,i===0?'primary':'');
    th.scope = 'col';
    if(sortable) {
      const b = button(name,async()=>{
        if(!canChange()) return;
        order = {field:key,direction:order?.field===key && order.direction==='asc'?'desc':'asc'};
        await search(0);
      });
      b.title = 'Sort by '+key;
      if(key==='priority') {
        b.replaceChildren(el('span',name,'priority-label'),el('span','Pri.','short-label'));
        b.setAttribute('aria-label','Priority');
      }
      if(order?.field===key) {
        th.setAttribute('aria-sort',order.direction==='asc'?'ascending':'descending');
        b.append(icon('asc'));
      }
      th.append(b);
    } else th.textContent = name;
    tr.append(th);
  }
  $('heading').replaceChildren(tr);
  $('list').querySelector('table').style.minWidth = keys.length<=4?'0':Math.max(0,keys.length-1)*88+170+'px';
}
function setFilters() {
  $('filters').replaceChildren();
  for(const [name,code] of Object.entries(presets)) {
    const b = button(name,()=>startQuery(code));
    b.dataset.code = code;
    $('filters').append(b);
  }
  if(bases.length) {
    const b = button('Bases',()=>openView(view??bases[0]));
    b.id = 'saved';
    $('filters').append(b);
  }
}
function selectedFilter() {
  $('base-panel').hidden = !view;
  document.querySelector('.expression').hidden = !!view;
  for(const b of $('filters').children) {
    const selected = view ? b.id==='saved' : b.dataset.code===filter;
    b.classList.toggle('active',selected);
    b.setAttribute('aria-pressed',String(selected));
  }
}
function queryArgs(offset) {
  const args = {select:columns,limit:pageSize,offset};
  if(filter.trim()) args.where=filter;
  if(order) args.order_by=[order];
  return args;
}
async function search(next=page,prefer=file?.path) {
  notice('query-error');
  selectedFilter();
  let reply;
  try { reply = view?await call('base',view):await call('query',queryArgs(next*pageSize)); }
  catch(error) {
    if(lastSearch) {
      ({filter,order,columns}=lastSearch);
      view=bases.find(v=>v.path===lastSearch.view?.path && v.index===lastSearch.view?.index);
      $('view').value=String(bases.indexOf(view));
      selectedFilter();
    }
    notice('query-error',error.message);
    $('count').textContent=lastSearch?'Showing the previous results':'No results';
    $('timing').textContent='';
    return;
  }
  lastSearch={filter,order,columns,view};
  const container = $('rows');
  container.replaceChildren();
  page = next;
  let total;
  if(!view) {
    total = reply.meta.total_count;
    if(total>0 && next*pageSize>=total) return search(Math.ceil(total/pageSize)-1,prefer);
    rows = reply.results;
    renderHeading(columns,true);
    for(const {path,values} of rows) {
      const data = columns.map(k=>values[k.replace(/^(file|raw)\./,'')]);
      container.append(rowNode(path,data,columns));
    }
  } else {
    const keys = reply.columns.map(col=>col.key);
    renderHeading(keys,false);
    total = reply.matched;
    rows = [];
    for(const group of reply.groups?.length ? reply.groups : [{rows:reply.rows.map((_,i)=>i)}]) {
      if(Object.hasOwn(group,'key')) {
        const header = el('tr');
        const th = el('th',compact(group.key)||'No group');
        th.colSpan=keys.length; th.scope='rowgroup';
        header.append(th);
        container.append(header);
      }
      for(const index of group.rows) {
        const row = reply.rows[index];
        rows.push(row);
        container.append(rowNode(row.path,row.cells.map(c=>c.unavailable?'Unavailable':c.value),keys));
      }
    }
  }
  diagnostics = reply.diagnostics??[];
  $('diagnostics').textContent = number(diagnostics.length)+' issues';
  $('diagnostics').hidden = !diagnostics.length;
  $('list').scrollTop=0;
  const count = (page || total>rows.length) && rows.length
    ? number(page*pageSize+1)+'–'+number(page*pageSize+rows.length)+' of '+number(total)
    : number(total)+(total===1?' note':' notes');
  $('count').textContent = count;
  $('timing').textContent = (reply.ms<1?'<1':Math.round(reply.ms))+' ms in WASM';
  $('pager').hidden = !!view || total<=pageSize;
  $('back').disabled = !page;
  $('next').disabled = !reply.meta?.has_more;
  $('empty').hidden = !!rows.length;
  const path = rows.find(r=>r.path===prefer)?.path ?? rows[0]?.path;
  await inspect(path);
}

async function startQuery(code) {
  if(!canChange()) return;
  filter = $('where').value = code;
  view = undefined;
  await search(0);
}
async function openView(value) {
  if(!canChange()) {
    $('view').value=String(bases.indexOf(view));
    return;
  }
  view = value;
  $('view').value = String(bases.indexOf(view));
  await search(0);
}
on('run',()=>startQuery($('where').value));
on('clear',()=>startQuery(''));
on('back',()=>canChange() && search(page-1));
on('next',()=>canChange() && search(page+1));
$('where').onkeydown = e=>{if(e.key==='Enter'&&!e.isComposing) $('run').click();};
$('view').onchange = ()=>guard(()=>openView(bases[Number($('view').value)]));
on('source',()=>choose(view.path));
on('fields',()=>{
  const field = ask('Choose columns','Comma-separated fields',columns.join(', '));
  $('content').append(el('p','The first field is the row label. Try title, status, raw.priority, file.name or a field from your own notes.'));
  submit('Show columns',async()=>{
    const list = field.value.split(',').map(v=>v.trim()).filter(Boolean);
    if(!list.length || list.length>12) throw Error('Choose between 1 and 12 fields.');
    if(!canChange()) return;
    await call('query',{select:list,limit:0});
    columns = list;
    order = undefined;
    modal.close();
    await search(0);
  });
});

function syncScroll() {
  $('numbers').scrollTop=input.scrollTop;
  $('highlight').scrollTop=input.scrollTop;
  $('highlight').scrollLeft=input.scrollLeft;
}
function paint() {
  const text = input.value, lines = text.split('\n');
  const pre = $('highlight');
  pre.replaceChildren();
  $('numbers').textContent = lines.length>5000?'':lines.map((_,i)=>i+1).join('\n');
  if (text.length>160000 || lines.length>5000) {
    pre.textContent=text+'\n';
    syncScroll();
    return;
  }
  let yaml = file?.path.endsWith('.base') || file?.path.endsWith('.yaml');
  const frag = document.createDocumentFragment();
  const mark = (s,cls)=>frag.append(el('span',s,cls));
  const inline = (text,pattern,cls)=>{
    let pos=0;
    for(const match of text.matchAll(pattern)) {
      frag.append(text.slice(pos,match.index));
      mark(match[0],cls);
      pos=match.index+match[0].length;
    }
    frag.append(text.slice(pos));
  };
  lines.forEach((line,i)=>{
    if(line==='---' && (!i || yaml)) {
      yaml = !i;
      mark(line,'comment');
    } else if(yaml) {
      const m = line.match(/^(\s*[-\w. ]+:\s*)(.*)$/);
      if(m) mark(m[1],'key');
      const rest = m?m[2]:line;
      const index = rest.search(/(?:^|\s)#/);
      const value = index>=0?rest.slice(0,index):rest;
      mark(value,/^(?:true|false|null|-?\d+\b)/.test(value)?'number':'text');
      if(index>=0) mark(rest.slice(index),'comment');
    } else if(/^#{1,6}\s/.test(line)) mark(line,'head');
    else inline(line,/\[\[[^\]\n]*\]\]/g,'link');
    frag.append('\n');
  });
  pre.append(frag);
  syncScroll();
}
function editState() {
  dirty = !!file && original!==input.value;
  $('discard').hidden=!dirty;
  $('save').disabled=!dirty;
  $('state').textContent=!file?'No note selected':dirty?'Unsaved changes':
    file.valid?(status.saved?'Saved in browser':'Saved in memory'):'Check validation issues';
  $('more').disabled=!file;
  $('properties').disabled=!file || dirty;
  $('properties').title=dirty?'Save or discard edits to inspect properties':'Effective properties and defaults';
}
function properties() {
  const panel = $('details');
  panel.replaceChildren();
  if(!file) return;
  function list(title,values,defaults=false) {
    const dl = el('dl');
    for(const [key,value] of Object.entries(values)) {
      const d = el('dd',compact(value));
      if(defaults&&!Object.hasOwn(file.frontmatter,key)) d.append(el('small','Derived'));
      dl.append(el('dt',key),d);
    }
    if(dl.childNodes.length) panel.append(el('h3',title),dl);
  }
  list('Effective properties',file.effective_frontmatter,true);
  list('Resolved links',file.resolved_links??{});
  list('Source',{Path:file.path,Types:file.types.length?file.types:'None',Revision:file.revision});
  panel.append(el('p','Derived values can come from the path or a read default. They do not appear in the source.'));
}
function tab(source) {
  $('editor').hidden=!source;
  $('details').hidden=source;
  for(const [id,active] of [['markdown',source],['properties',!source]]) {
    $(id).classList.toggle('selected',active);
    $(id).setAttribute('aria-pressed',String(active));
  }
  if(source) syncScroll();
  else properties();
}
async function inspect(path) {
  const result = path ? await call('read',{path}) : undefined;
  file=result;
  for(const row of $('rows').children) row.classList.toggle('selected',!!path && row.dataset.path===path);
  $('filename').textContent=path?baseName(path):'Select a note';
  $('filename').title=path??'';
  $('directory').textContent=path?(path.slice(0,path.lastIndexOf('/')+1)||'/'):'';
  issues=file?.diagnostics??[];
  $('issues').hidden=!issues.length;
  $('issues').textContent=number(issues.length)+(issues.length===1?' issue':' issues');
  notice('save-error');
  input.disabled=!path;
  input.value=file?.document??'';
  original=input.value;
  input.scrollLeft=input.scrollTop=0;
  paint();
  editState();
  tab(true);
}
async function choose(path) {
  if(path!==file?.path) {
    if(!canChange()) return;
    await inspect(path);
  }
  $('main').classList.add('show-editor');
}
input.oninput=()=>{ notice('save-error'); paint(); editState(); };
input.onscroll=syncScroll;
on('markdown',()=>tab(true));
on('properties',()=>tab(false));
on('return',()=>$('main').classList.remove('show-editor'));
on('discard',()=>{
  input.value=original;
  notice('save-error');
  paint();
  editState();
});
function updateState(state) {
  status=state;
  $('undo').disabled=!status.undo;
  $('redo').disabled=!status.redo;
  const n=status.catalog.records;
  const label=status.saved?'saved in this browser':sample==='custom'?'in your local copy':'in the example collection';
  $('subtitle').textContent=number(n)+(n===1?' record ':' records ')+label;
  $('storage').textContent=status.saved?'Saved locally':'In memory';
  $('browser').classList.toggle('saved',!!status.saved);
  $('browser').title=status.saved?'Manage browser copies · version '+number(status.version):'Save a copy in this browser';
}
async function afterWrite(state,noticeText,path) {
  changed = !state.saved;
  dirty = false;
  updateState(state);
  if(modal.open) modal.close();
  await listBases();
  $('where').value=filter;
  await search(page,path);
  if(path && state.paths?.includes(path) && path!==file?.path) {
    // Keep the last edit accessible even when it just left the filter.
    await inspect(path);
  }
  if(!file) $('main').classList.remove('show-editor');
  message(noticeText);
}
function editorSource() {
  if(!dirty) return file.document;
  return file.document.includes('\r\n')&&!file.document.replaceAll('\r\n','').includes('\n')
    ? input.value.replaceAll('\n','\r\n') : input.value;
}
on('save',async()=>{
  const result = await call('save',{version:status.version,operation:{
    op:'save',path:file.path,document:editorSource(),if_revision:file.revision,update_refs:true,
    base:{path:file.path,document:file.document,revision:file.revision}
  }});
  await afterWrite(result,result.saved?'Note saved in browser':'Note saved in memory',result.path);
},'save-error');
for(const key of ['undo','redo']) on(key,async()=>{
  if(!canChange()) return;
  const result = await call(key,{version:status.version});
  await afterWrite(result,key==='undo'?'Change undone':'Change restored');
});

function showProblems(title,items,description='') {
  const box = dialog(title);
  if(description) box.append(el('p',description));
  if(!items.length) box.append(el('p','No validation issues found.'));
  for(const issue of items.slice(0,120)) {
    const summary = [issue.field,issue.message??issue.code].filter(Boolean).join(' · ');
    if(issue.path) option(issue.path,summary,async()=>{
      modal.close();
      await choose(issue.path);
    });
    else box.append(el('p',summary));
  }
  if(items.length>120) box.append(el('p','Showing the first 120 issues.'));
}
on('issues',()=>showProblems('Note issues',issues));
on('diagnostics',()=>showProblems('Query issues',diagnostics));
on('validate',async()=>{
  const report = await call('validate');
  if(report.error) throw Error(report.error.code);
  showProblems('Collection validation',report.diagnostics,
    number(report.records)+' records checked. '+number(report.invalid_records)+' invalid.');
});

on('new',()=>{
  if(!canChange()) return;
  const typed = sample==='survey'||sample==='large';
  const path = ask('New note','Relative path',typed?'Tasks/Untitled.md':'Untitled.md');
  const start=path.value.indexOf('Untitled');
  path.setSelectionRange(start,start+8);
  const title=el('input');
  const label=el('label','Title');
  label.htmlFor=title.id='new-title';
  title.placeholder='Use the file name';
  $('content').append(label,title);
  submit('Create note',async()=>{
    const filename = path.value.trim();
    const name=title.value.trim()||baseName(filename).replace(/\.md$/i,'');
    const frontmatter = typed?{type:'task',title:name,status:'open'}:{title:name};
    const result = await call('save',{version:status.version,operation:{op:'create',path:filename,frontmatter,body:''}});
    await afterWrite(result,'Note created',result.path);
    $('main').classList.add('show-editor');
  });
});
async function review(op) {
  if(!canChange()) return;
  const removing=op.op==='delete';
  const {version,changes,path}=await call('preview',{operation:op,version:status.version});
  const n=Object.keys(changes).length;
  if(!n) throw Error('There are no changes to apply.');
  const content=dialog(removing?'Delete this note?':'Review rename');
  content.append(el('p',number(n)+(n===1?' path changes':' paths change')+' in this copy. Expand an entry to see the new source.'));
  for(const [key,text] of Object.entries(changes)) {
    const details=el('details');
    details.append(el('summary',(text===null?'Remove ':'Write ')+key),el('pre',text??'This file will be removed.'));
    content.append(details);
  }
  submit(removing?'Delete note':'Apply rename',async()=>{
    const result=await call('apply',{version});
    await afterWrite(result,removing?'Note deleted':'Rename applied',removing?null:path);
  },removing?'danger':'');
}
// The user supplies two snapshots. The saved file is the third. Keep
// original bytes until someone actually edits a textarea (which normalizes
// CRLF on assignment), and leave the main editor untouched on cancel.
async function startMerge() {
  const {previous,example}=await call('versions',{path:file.path});
  const base=previous??file.document;
  mergeSources({
    path:file.path,revision:file.revision,version:status.version,
    original:{path:file.path,source:base},incoming:{path:file.path,source:dirty?editorSource():base},
    previous:previous!==undefined,example:example && sample==='survey' && !dirty
  });
}
function mergePanel(title,state) {
  const box=dialog(title,true);
  box.append(el('div',state.path,'merge-path'));
  return box;
}
function mergeActions(previous,title,next) {
  const go=button(title,next,'solid');
  $('actions').append(button('Back',previous),go);
  return go;
}
function mergeSource(key,item) {
  const section=el('section',undefined,'merge-source');
  const bar=el('div',undefined,'merge-bar');
  const field=el('textarea'),label=el('label',key==='original'?'Original version':'Incoming version');
  field.id=label.htmlFor='merge-'+key;
  field.spellcheck=false;
  field.autocapitalize='off';
  field.value=item.source;
  field.oninput=()=>{
    const crlf=item.source.includes('\r\n')&&!item.source.replaceAll('\r\n','').includes('\n');
    item.source=crlf?field.value.replaceAll('\n','\r\n'):field.value;
  };
  const picker=el('input');
  picker.type='file';
  picker.hidden=true;
  picker.accept='.md,.markdown,.yaml,.yml,.txt';
  picker.setAttribute('aria-label','Open '+key+' file');
  picker.onchange=()=>guard(async()=>{
    const f=picker.files[0];
    if(!f) return;
    picker.value='';
    if(f.size>2*1024*1024) throw Error('Choose a version smaller than 2 MiB.');
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await f.arrayBuffer());
    field.value=item.source=text;
    notice('dialog-error');
    field.focus();
  });
  const load=button('Open file',()=>picker.click(),'secondary');
  load.setAttribute('aria-label','Choose '+key+' file');
  bar.append(label,load,picker);
  section.append(bar,field);
  return section;
}
function mergeSources(state) {
  const box=mergePanel('Merge another edit',state);
  const hint=dirty?'The incoming version starts with your unsaved edits.':
    state.previous?'The original starts with the previous save.':'Both boxes start with the saved note.';
  box.append(el('p','Compare the version you started from and the edit you received with your saved note. '+hint));
  const pair=el('div',undefined,'merge-pair');
  pair.append(mergeSource('original',state.original),mergeSource('incoming',state.incoming));
  box.append(pair);
  const paths=el('details');
  paths.append(el('summary','File paths'));
  paths.open=[state.original,state.incoming].some(v=>v.path!==state.path);
  for(const [name,item] of [['Original',state.original],['Incoming',state.incoming]]) {
    const field=el('input'),label=el('label',name+' path');
    field.id=label.htmlFor='merge-path-'+name.toLowerCase();
    field.value=item.path;
    field.oninput=()=>item.path=field.value;
    paths.append(label,field);
  }
  box.append(paths);
  const saved=el('details');
  saved.append(el('summary','Current saved note'),el('pre',file.document));
  box.append(saved);
  if(state.example) {
    const demo=button('Load example edits',()=>{
      const origin=file.document.replace('priority: 1','priority: 3').replace('fieldwork, prep','fieldwork')
        .replace('Use the new contour lines around the creek.','Take a copy of the survey route.');
      state.original={path:state.path,source:origin};
      state.incoming={path:state.path,source:origin.replace('priority: 3','priority: 2').replace('[fieldwork]','[fieldwork, navigation]')
        .replace('Take a copy of the survey route.','Mark the river crossing in pencil.')};
      state.previous=state.example=false;
      state.demo=true;
      mergeSources(state);
    },'secondary');
    demo.id='merge-example';
    $('actions').append(demo);
  }
  if(state.demo) box.querySelector('p').textContent='Both copies changed the priority and the last line. The saved note and the incoming edit each added a tag.';
  submit('Compare',async()=>{
    const {original,incoming,version,path,revision}=state;
    if(original.source===incoming.source && original.path===incoming.path) throw Error('The incoming version matches the original. Choose a different file or edit the text.');
    if([original,incoming].some(v=>v.source.length>2*1024*1024)) throw Error('Choose versions smaller than 2 MiB.');
    const operation={op:'save',path,base:{path:original.path,document:original.source},
      to:incoming.path,document:incoming.source,if_revision:revision,update_refs:true};
    const review=await call('merge',{version,operation});
    const sides=[];
    const context={state,operation,review,sides};
    if(!review.conflicts.length) return previewMerge(context);
    return chooseMerge(context);
  });
}
function showSide(side) {
  if(side.missing) return 'Field removed';
  if(Object.hasOwn(side,'text')) return side.text===''?'Empty text':side.text;
  return typeof side.value==='bigint'?String(side.value):JSON.stringify(side.value,(_,v)=>
    typeof v==='bigint' && JSON.rawJSON?JSON.rawJSON(String(v)):v,2);
}
function chooseMerge(context) {
  const {state,review,sides}=context;
  const total=review.conflicts.length;
  const box=mergePanel('Choose changes',state);
  box.append(el('p','Pick one version for each conflict. Independent edits are already combined.'));
  const progress=el('span',undefined,'merge-progress');
  progress.setAttribute('role','status');
  $('actions').append(progress);
  const go=mergeActions(()=>mergeSources(state),'Preview result',()=>previewMerge(context));
  const sync=()=>{
    const done=sides.filter(Boolean).length;
    go.disabled=done!==total;
    progress.textContent=done+' of '+total+' chosen';
  };
  if(total>250) {
    box.append(el('p','This note has more than 250 conflicts. Use the command line to resolve it.'));
    go.remove();progress.remove();
    return;
  }
  review.conflicts.forEach((conflict,i)=>{
    const group=el('fieldset',undefined,'merge-conflict');
    const title=conflict.field===null?heading(conflict.kind):conflict.field||'(empty key)';
    group.append(el('legend',title));
    const original=el('details');
    original.append(el('summary','Original '+(conflict.field===null?conflict.kind:'value')),el('pre',showSide(conflict.base)));
    group.append(original);
    const pair=el('div',undefined,'merge-pair');
    for(const [label,value,data] of [['Current','current',conflict.first],['Incoming','incoming',conflict.second]]) {
      const tile=el('label',undefined,'merge-side');
      const radio=el('input');
      radio.type='radio'; radio.value=value; radio.name='choice-'+i;
      radio.checked=sides[i]===value;
      radio.onchange=()=>{sides[i]=value;sync();};
      const header=el('span');
      header.append(radio,label);
      const code=el('pre',showSide(data));
      tile.append(header,code);
      pair.append(tile);
    }
    group.append(pair);
    box.append(group);
  });
  sync();
}
async function previewMerge(context) {
  const {state,operation,review,sides}=context;
  const resolution={digest:review.digest,choices:sides};
  const result=await call('preview',{version:state.version,operation:{...operation,resolution}});
  const box=mergePanel('Review merged note',{path:result.path});
  const paths=Object.keys(result.changes);
  const back=()=>review.conflicts.length?chooseMerge(context):mergeSources(state);
  if(!paths.length) {
    box.append(el('p','The result matches your saved note.'));
    $('actions').append(button('Back',back),button('Close',()=>modal.close(),'solid'));
    return;
  }
  box.append(el('p',status.saved?'The following changes will be saved in this browser.':'The following changes will be applied to the in-memory copy.'));
  box.append(el('pre',result.changes[result.path],'merge-result'));
  for(const path of paths) {
    if(path===result.path) continue;
    const text=result.changes[path];
    const node=el('details');
    node.append(el('summary',(text===null?'Remove ':'Update ')+path),el('pre',text??'This path will be removed.'));
    box.append(node);
  }
  mergeActions(back,'Apply merge',async()=>{
    const saved=await call('apply',{version:result.version});
    await afterWrite(saved,saved.saved?'Merge saved in browser':'Merge applied in memory',saved.path);
  });
}

on('more',()=>{
  dialog(baseName(file.path));
  option('Rename note','Preview the new path and changes to incoming links.',()=>{
    const dest=ask('Rename note','New relative path',file.path);
    submit('Preview rename',()=>review({op:'rename',from:file.path,to:dest.value,update_refs:true,if_revision:file.revision}));
  });
  option('Merge another edit','Compare two versions with the saved note and choose how to combine them.',startMerge);
  option('Download source','Save the current document to your device.',()=>{
    download(baseName(file.path),editorSource(),'text/plain');
    modal.close();
  });
  option('Delete note','Review the change before removing this note.',()=>review({
    op:'delete',path:file.path,if_revision:file.revision
  }),'danger');
});
function download(name,text,mime) {
  const link=el('a');
  link.href=URL.createObjectURL(new Blob([text],{type:mime}));
  link.download=name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),20000);
}
on('export',async()=>{
  if(dirty) throw Error('Save or discard the current note before exporting.');
  const text=JSON.stringify(await call('export'),null,2);
  download('mdbase-'+sample+'.json',text+'\n','application/json');
  message('Requested a JSON copy of all loaded files');
});
const names={survey:'Field survey',bases:'Project hours',large:'10,000 observations'};
async function listBases() {
  const old=view;
  const files = await call('bases');
  bases = files.flatMap(base=>base.views.map(v=>({path:base.path,index:v.index,name:v.name||v.type})));
  if(old) view=bases.find(b=>b.path===old.path && b.index===old.index);
  $('view').replaceChildren();
  bases.forEach((item,i)=>{
    const opt=el('option',item.name+' · '+baseName(item.path));
    opt.value=String(i);
    $('view').append(opt);
  });
  $('view').value = String(bases.indexOf(view));
  setFilters();
}
async function load(key,uploaded,label,saved) {
  const state = await call('open',saved?{saved}:uploaded?{files:uploaded}:{sample:key});
  modal.close();
  file=view=lastSearch=undefined;
  $('rows').replaceChildren();
  $('heading').replaceChildren();
  await inspect();
  changed=dirty=false;
  sample=key;
  $('name').textContent=label || names[key];
  updateState(state);
  $('main').classList.remove('show-editor');
  columns=['title','priority','due','status'];
  const tasks = key==='survey'||key==='large';
  filter = $('where').value = tasks?presets['Open tasks']:'';
  order = tasks?{field:'priority',direction:'asc'}:undefined;
  await listBases();
  if(key==='bases') {
    view=bases.find(b=>b.name==='Projects')??bases[0];
    $('view').value=String(bases.indexOf(view));
  }
  await search(0,key==='survey'?'Tasks/Print maps.md':undefined);
}
function savedState(state) {
  changed=false;
  updateState(state);
  editState();
  notice('save-error');
}
function saveCopy() {
  const label=$('name').textContent;
  const field=ask('Save in this browser','Collection name',status.saved?label+' copy':label);
  field.maxLength=120;
  $('content').append(el('p','Notes and settings are stored as plain text in this browser. Future saves update this copy. Your original folder stays untouched.'),
    el('p','Browser data can be cleared. Export JSON for a separate backup.'));
  if(dirty) $('content').append(el('p','Your draft will stay in the editor. Use Save note to add it to the new copy.'));
  submit('Save copy',async()=>{
    const next=await call('copy',{name:field.value,version:status.version});
    $('name').textContent=next.saved.name;
    savedState(next);
    modal.close();
    message(dirty?'Copy saved. Your draft still needs saving.':'Collection saved in this browser');
  });
}
function removeCopy(info) {
  const active=status.saved?.id===info.id;
  const box=dialog('Remove browser copy?');
  box.append(el('p','Remove “'+info.name+'” from this browser? This deletes all '+number(info.count)+' files in the saved copy. Your original folder stays untouched.'));
  if(active)box.append(el('p','The open copy will stay in memory until you leave this tab.'));
  submit('Remove copy',async()=>{
    const next=await call('remove',{info});
    if(active){
      savedState(next);
      changed=true;
    }
    modal.close();
    message('Browser copy removed');
  },'danger');
}
async function browserCopies() {
  const box=dialog('Browser copies');
  option(status.saved?'Save as a new copy':'Save in this browser',
    'Keep this collection across reloads on this device.',saveCopy);
  box.append(el('h3','Saved collections'));
  const list=await call('saved');
  if(!list.length)box.append(el('p','Your saved collections will appear here.'));
  for(const info of list) {
    const active=info.id===status.saved?.id;
    const row=el('div',undefined,'saved-row');
    const open=button(info.name,async()=>{
      if(canOpen())await load('custom',undefined,info.name,info);
    },'option');
    const stamp=active?(status.version===info.version?'Open here':'Newer version'):'';
    open.append(el('small',[stamp,number(info.count)+(info.count===1?' file':' files'),
      new Date(info.updated).toLocaleString()].filter(Boolean).join(' · ')));
    const remove=button('Remove',()=>removeCopy(info),'danger');
    remove.setAttribute('aria-label','Remove '+info.name+' from this browser');
    row.append(open,remove);
    box.append(row);
  }
}
on('browser',browserCopies);
function openDialog() {
  const box=dialog('Open a collection');
  box.append(el('p','This tab works offline. Imported folders stay untouched. Export JSON or save a browser copy to keep your changes.'));
  option('Browser copies','Save this collection or reopen one you saved earlier.',browserCopies);
  option('Choose a folder','Read Markdown, YAML, JSON and Bases files. Hidden folders are skipped.',()=>$('folder').click());
  option('Import a JSON copy','Reopen a collection exported by this page.',()=>$('json').click());
  box.append(el('h3','Examples'));
  const details = {
    survey:'Edit typed notes and rename links between them.',
    bases:'Open TaskNotes and Obsidian Bases views.',
    large:'Try filtering and sorting 10,000 generated notes.'
  };
  for(const [key,name] of Object.entries(names)) option(name,details[key],async()=>{
    if(canOpen()) await load(key);
  });
}
on('switch',openDialog);
on('import',openDialog);
const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
async function readText(f) {
  try {return decoder.decode(await f.arrayBuffer());}
  catch {throw Error('Could not read '+f.name+' as UTF-8 text.');}
}
$('folder').onchange = ()=>guard(async()=>{
  const items=Array.from($('folder').files);
  $('folder').value='';
  if(!items.length||!canOpen()) return;
  const files=Object.create(null);
  let bytes=0, count=0;
  const nested = new Set(items.filter(file=>file.name==='mdbase.yaml' && file.webkitRelativePath.split('/').length>2)
    .map(file=>file.webkitRelativePath.split('/').slice(1,-1).join('/')));
  for(const file of items) {
    const parts = file.webkitRelativePath.split('/').slice(1);
    if(!parts.length || parts.some(p=>p.startsWith('.') || p==='node_modules')) continue;
    if(!/\.(md|markdown|json|yaml|yml|base)$/i.test(file.name)) continue;
    const boundary = parts.findIndex((p,i)=>i>0 && nested.has(parts.slice(0,i).join('/')));
    if(boundary>0) {
      files[parts.slice(0,boundary).join('/')+'/mdbase.yaml']='';
      continue;
    }
    bytes += file.size;
    if(++count>15000 || bytes>24*1024*1024) throw Error('Choose a smaller folder with up to 15,000 files and 24 MiB of text.');
    files[parts.join('/')]=await readText(file);
  }
  await load('custom',files,items[0].webkitRelativePath.split('/')[0]);
});
$('json').onchange = ()=>guard(async()=>{
  const [f]=$('json').files;
  $('json').value='';
  if(!f || !canOpen()) return;
  if(f.size>48*1024*1024) throw Error('The JSON file is too large for this example.');
  const data=JSON.parse((await readText(f)).replace(/^\uFEFF/,''));
  await load('custom',data,f.name);
});

on('help',()=>{
  const box = dialog('Using mdbase blood');
  box.append(el('p','Blood runs in a WebAssembly worker. Save note updates the open collection. Use Open → Browser copies to save across reloads on this device. Export JSON keeps all files, including types and configuration.'),
    el('h3','Try a CEL filter'));
  for(const code of ['status == "open" && priority <= 2','file.body.contains("route")','file.tags.exists(t, t == "equipment")']) {
    option(code,'',()=>{modal.close();return startQuery(code);});
  }
  box.append(el('h3','Editing'),el('p','Select a note to edit its source. Properties shows values after path rules and read defaults. Use the note menu for renames, deletion and downloads.'),
    el('h3','Keyboard'),el('p','Enter runs the filter. Ctrl or ⌘ S saves a note. Ctrl or ⌘ Enter runs the current query.'));
});
document.addEventListener('keydown',event=>{
  if(modal.open || !(event.ctrlKey||event.metaKey)) return;
  if(event.key.toLowerCase()==='s') { event.preventDefault(); $('save').click(); }
  if(event.key==='Enter' && !view) { event.preventDefault(); $('run').click(); }
});
addEventListener('beforeunload',event=>{
  if(dirty||changed) { event.preventDefault(); event.returnValue=''; }
});
async function boot() {
  const raw=atob($('binary').textContent.trim());
  const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
  await call('init',{bytes,samples:JSON.parse($('samples').textContent)},[bytes.buffer]);
  URL.revokeObjectURL(workerUrl);
  for(const id of ['binary','samples','worker']) $(id).remove();
  await load('survey');
  $('main').inert=false;
  $('startup').hidden=true;
}
boot().catch(e=>terminate('Could not open the local example. '+e.message));
