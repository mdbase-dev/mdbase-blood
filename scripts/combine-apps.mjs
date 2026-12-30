// Combine two locally built files. Keep one Wasm module, mount one app at
// a time and transfer only the selected local name across the reload.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,renameSync,chmodSync} from 'node:fs';

function read(which){
  const page=readFileSync('build/'+which+'.html','utf8');
  const part=(open,close)=>{
    const start=page.indexOf(open),end=page.indexOf(close,start+open.length);
    assert.ok(start!==-1&&end>start,which+': missing '+open);
    return page.slice(start+open.length,end);
  };
  return {
    head:page.slice(0,page.indexOf('<title>')),
    css:part('<style>','</style>'),
    wasm:part('<script id="blood-wasm" type="application/wasm">','</script>'),
    script:part('<script type="module">','</script>'),
  };
}
const apps={tasknotes:read('tasknotes'),editor:read('editor')};
assert.equal(apps.tasknotes.head,apps.editor.head);
const binary=readFileSync('build/mdbase.wasm').toString('base64');
const parts=[];
for(const [id,{css,wasm,script}] of Object.entries(apps)){
  assert.ok(wasm===binary,'Rebuild '+id+' with the current Blood engine.');
  assert.ok(!/<\/script/i.test(css+script),'Unexpected script delimiter');
  parts.push('<script id="'+id+'-css" type="text/plain">'+css+'</script>');
  parts.push('<script id="'+id+'-source" type="text/plain">'+script+'</script>');
}

// No URL, module path or source is read from storage. Use textContent for
// both programs. Activation is limited to the two components built above.
function launch(){
  const root=document.documentElement;
  root.dataset.bloodSuite='local';
  let state;
  try{state=JSON.parse(sessionStorage.getItem('mdbase-blood:app:'+location.pathname));}catch{}
  const id=state?.app==='editor'?'editor':'tasknotes';
  if(typeof state?.name==='string')root.dataset.bloodCollection=state.name;
  for(const [tag,kind] of [['style','css'],['script','source']]){
    const el=document.createElement(tag);
    if(tag==='script')el.type='module';
    el.textContent=document.getElementById(id+'-'+kind).textContent;
    for(const name of ['editor','tasknotes'])document.getElementById(name+'-'+kind).remove();
    document.head.appendChild(el);
  }
}
const html=apps.editor.head+'<title>TaskNotes &amp; Editor · Blood</title></head><body>\n'+
  '<div id="root"><main class="blood-loading">Opening your local collection…</main></div>\n'+
  '<script id="blood-wasm" type="application/wasm">'+binary+'</script>\n'+
  parts.join('\n')+'\n<script>('+launch.toString()+')()</script></body></html>';
const destination='build/workspace.html';
writeFileSync(destination+'.part',html,{mode:0o600});
chmodSync(destination+'.part',0o600);
renameSync(destination+'.part',destination);
console.log('TaskNotes + Editor with one Blood Wasm module in '+destination+' ('+Buffer.byteLength(html)+' bytes)');
