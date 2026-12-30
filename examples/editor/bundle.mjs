// Run through scripts/editor in an isolated tree from a local Connect checkout.
import {build} from 'vite';
import {readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import integration from './vitest.config.mjs';

const {test:_,...config}=integration;
const shell=resolve('shell.jsx');
const root='../../examples/tasks';
const demo=Object.fromEntries(readdirSync(root,{recursive:true,withFileTypes:true})
  .filter(entry=>entry.isFile()).map(entry=>{
    const path=entry.parentPath+'/'+entry.name;
    return [path.slice(root.length+1),readFileSync(path,'utf8')];
  }).sort(([a],[b])=>a<b?-1:a>b?1:0));
assert.ok(demo['Tasks/Print maps.md']&&demo['_types/task.md']);
const result=await build({
  ...config,configFile:false,base:'./',publicDir:false,mode:'production',
  define:{...config.define,__STARTER_TASKS__:JSON.stringify(demo)},
  resolve:{...config.resolve,alias:[
    {find:/^\.\/offline-shell$/,replacement:shell},
    {find:/^@mdbase-dev\/ui\/app-switcher$/,replacement:shell},
    ...config.resolve.alias.filter(({replacement})=>!replacement.endsWith('ui-fixture.mjs')),
  ]},
  logLevel:'warn',
  build:{target:'es2022',write:false,assetsInlineLimit:100000000,cssCodeSplit:false,modulePreload:false,
    chunkSizeWarningLimit:65536,
    rolldownOptions:{input:resolve('local.jsx'),output:{format:'es',codeSplitting:false}}},
});
const scripts=result.output.filter(x=>x.type==='chunk');
const styles=result.output.filter(x=>x.fileName.endsWith('.css'));
assert.deepEqual([scripts.length,styles.length,result.output.length],[1,1,2],result.output.map(x=>x.fileName).join(', '));
const chunk=scripts[0];
// Rolldown can retain a self-edge in the graph for inlined imports.
assert.deepEqual(chunk.imports,[]);
for(const path of chunk.dynamicImports){
  assert.equal(path,chunk.fileName);
  assert.ok(!chunk.code.includes(path.split('/').at(-1)),'A chunk still imports itself by URL');
}
const modules=Object.keys(chunk.modules);
for(const path of ['src/App.tsx','src/native-gateway.ts','lib/sdk.mjs','lib/engine.mjs']){
  assert.ok(modules.some(id=>id.endsWith('/'+path)),path+' was not bundled');
}
assert.ok(!modules.some(id=>/editor-fixture|ui-fixture|\/sdk\/dist\/testing\//.test(id)));
const css=styles[0].source.toString();
assert.ok(!/url\(\s*['"]?(?:https?:|\/)/i.test(css),'An external style dependency is present');
const code=chunk.code.replace(/<\/script/gi,'<\\/script');
const wasm=readFileSync('../../build/mdbase.wasm');
assert.equal(WebAssembly.Module.imports(new WebAssembly.Module(wasm)).length,0);
const html=`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; connect-src data: blob:; style-src 'unsafe-inline' data:; font-src data: blob:; img-src data: blob:; media-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>mdbase Editor · Blood</title>
<style>${css.replace(/<\/style/gi,'<\\/style')}</style></head><body>
<div id="root"><main class="blood-loading">Opening your local collection…</main></div>
<script id="blood-wasm" type="application/wasm">${wasm.toString('base64')}</script>
<script type="module">${code}</script></body></html>`;
const file='../../build/editor.html';
writeFileSync(file+'.part',html,{mode:0o600});
renameSync(file+'.part',file);
console.log('Local Editor with Blood Wasm in build/editor.html ('+Buffer.byteLength(html)+' bytes)');
