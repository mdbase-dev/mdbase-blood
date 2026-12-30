// Run through scripts/editor in an isolated tree from a local Connect checkout.
import {build} from 'vite';
import {offlinePage} from './offline-page.mjs';
import {readFileSync,readdirSync} from 'node:fs';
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
offlinePage(result,['src/App.tsx','src/native-gateway.ts'],'mdbase Editor','../../build/mdbase.wasm','../../build/editor.html');
