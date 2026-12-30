// Build an offline example. Some browsers reject module workers on file:
// URLs. Inline the named imports and exports of our small module graph in
// isolated closures in a classic worker. Reject syntax outside this subset.
import {readFileSync,readdirSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname,join,relative} from 'node:path';

const demo='examples/browser/';
const read=file=>readFileSync(file,'utf8');
const modules=new Map();
function bundle(file) {
  const path=resolve(file);
  if(modules.has(path)) return modules.get(path);
  if(!/^(lib|examples\/browser)\//.test(relative('.',path))) throw Error('Unexpected module '+path);
  const names=[];
  const text=read(path).replace(/^import\s+\{([\w, ]+)\}\s+from\s+['"](\.[^'"]+)['"];/gm,(_,bindings,name)=>{
    const dependency=bundle(resolve(dirname(path),name));
    return 'const {'+bindings+'}='+dependency+';';
  }).replace(/^export ((?:async )?(?:function\*?|class|const) (\w+))/gm,(_,declaration,name)=>{
    names.push(name);
    return declaration;
  });
  if(/^\s*(?:import|export)\s/m.test(text)) throw Error('Unsupported worker module syntax in '+file);
  const id='module'+modules.size;
  modules.set(path,id);
  sources.push('const '+id+'=(()=>{\n'+text+'\nreturn {'+names.join(',')+'};\n})();');
  return id;
}
const sources=['"use strict";'];
bundle(demo+'worker.mjs');
function example(name) {
  const root='examples/'+name;
  const files={};
  for(const key of readdirSync(root,{recursive:true}).sort()) {
    if(/^[^.]([^/]*\/)?[^/]+\.(md|base|yaml)$/.test(key)) files[key]=read(join(root,key));
  }
  return files;
}
const samples={tasks:example('tasks'),bases:example('bases')};
if(!samples.tasks['Tasks/Print maps.md'] || !samples.bases['Views/Projects.base']) throw Error('Missing example documents');
const licenses=['LICENSE','PORT-LICENSE.txt','BLOOD-LICENSE.txt','UNICODE-LICENSE.txt'].map(file=>file+'\n'+read(file)).join('\n');
const module=readFileSync('build/mdbase.wasm');
if(WebAssembly.Module.imports(new WebAssembly.Module(module)).length) throw Error('The example needs freestanding WASM');
const content={
  '/* STYLES */':read(demo+'style.css'),
  'WASM_HERE':module.toString('base64'),
  'WORKER_HERE':sources.join('\n'),
  'SAMPLES_HERE':JSON.stringify(samples).replaceAll('<','\\u003c'),
  '/* APP */':read(demo+'app.mjs'),
  '</body>':'<script type="text/plain" id="licenses">'+licenses+'</script>\n</body>'
};
let html=read(demo+'index.html');
for(const [marker,text] of Object.entries(content)) {
  if(!html.includes(marker)) throw Error('Missing '+marker);
  if(marker!=='</body>' && /<\/(?:style|script)/i.test(text)) throw Error('Unescaped inline source');
  html=html.replace(marker,()=>text);
}
mkdirSync('build',{recursive:true});
writeFileSync('build/playground.html',html);
console.log('build/playground.html',Buffer.byteLength(html),'bytes,',modules.size,'embedded JS modules');
