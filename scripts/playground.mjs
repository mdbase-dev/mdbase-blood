// Build an offline example. Some browsers reject module workers on file:
// URLs. Inline the named imports and exports of our small module graph in
// isolated closures in a classic worker. Reject syntax outside this subset.
import {readFileSync,readdirSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname,join,relative} from 'node:path';

const demo='examples/browser/';
const read=file=>readFileSync(file,'utf8');
function bundle(file,modules,sources) {
  const path=resolve(file);
  if(modules.has(path)) return modules.get(path);
  if(!/^(lib|examples\/browser)\//.test(relative('.',path))) throw Error('Unexpected module '+path);
  const names=[];
  const text=read(path).replace(/^import\s+\{([\w, ]+)\}\s+from\s+['"](\.[^'"]+)['"];/gm,(_,bindings,name)=>{
    const dependency=bundle(resolve(dirname(path),name),modules,sources);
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
function buildPage(root,name){
  const modules=new Map();
  const sources=['"use strict";'];
  bundle(root+'worker.mjs',modules,sources);
  const content={
    '/* STYLES */':read(root+'style.css'),
    'WASM_HERE':module.toString('base64'),
    'WORKER_HERE':sources.join('\n'),
    'SAMPLES_HERE':JSON.stringify(samples).replaceAll('<','\\u003c'),
    '/* APP */':read(root+'app.mjs'),
    '</body>':'<script type="text/plain" id="licenses">'+licenses+'</script>\n</body>'
  };
  let html=read(root+'index.html');
  for(const [marker,text] of Object.entries(content)) {
    if(!html.includes(marker)) throw Error('Missing '+marker);
    if(marker!=='</body>' && /<\/(?:style|script)/i.test(text)) throw Error('Unescaped inline source');
    html=html.replace(marker,()=>text);
  }
  mkdirSync('build',{recursive:true});
  const output='build/'+name+'.html';
  writeFileSync(output,html);
  console.log(output,Buffer.byteLength(html),'bytes,',modules.size,'embedded JS modules');
}

buildPage(demo,'playground');
buildPage(demo+'exchange/','exchange');
