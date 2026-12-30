import {mkdirSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {build} from 'vite';
import react from '@vitejs/plugin-react';
import {lingui} from '@lingui/vite-plugin';
import {uiCatalogueImports} from './scripts/vite-ui-catalogues.ts';
import {offlinePage} from './host/editor/offline-page.mjs';

const version=JSON.parse(readFileSync('package.json','utf8')).version;
const mark='data:image/svg+xml;base64,'+readFileSync('public/tasknotes-mark.svg').toString('base64');
const result=await build({
  configFile:false,base:'./',publicDir:false,mode:'production',
  define:{
    __SELF_HOSTED_UI_ORIGIN__:'null',
    __APP_VERSION__:JSON.stringify(version),
    __APP_BUILD_REVISION__:JSON.stringify('blood-local'),
  },
  resolve:{alias:[
    {find:/^\.\.\/components\/app-switcher$/,replacement:resolve('switcher.jsx')},
  ]},
  plugins:[
    // Use the app's native fragment router for this one file. Its usual
    // /#... root would navigate away from a downloaded document.
    {name:'file-fragments',enforce:'pre',transform(code,id){
      if(!id.endsWith('/src/app/use-workspace-navigation.ts'))return;
      if(!code.includes('return `/#'))throw Error('Review the new route builder');
      return {code:code.replaceAll('import.meta.env.MODE','"self-hosted"')
        .replace('return `/#','return `#'),map:null};
    }},
    {name:'offline-services',enforce:'pre',load(id){
      // The SDK's *other* entry point boots a hosted Rust service worker.
      // The local launcher already supplies an opened client. Exclude that
      // worker and refuse attempts to open a second host.
      if(id.endsWith('/@mdbase-dev/sdk/dist/application/front-door.js'))
        return 'export function createMdbase(){throw Error("Connect sign-in is unavailable in this offline copy.")}';
      if(id===resolve('src/app/assets.ts'))return 'export const tasknotesMarkUrl='+JSON.stringify(mark);
    }},
    uiCatalogueImports(),react(),lingui({macroTransform:true}),
  ],
  logLevel:'warn',
  build:{target:'es2022',write:false,assetsInlineLimit:100000000,cssCodeSplit:false,modulePreload:false,
    chunkSizeWarningLimit:65536,
    rolldownOptions:{input:resolve('local.jsx'),output:{format:'es',codeSplitting:false}}},
});
mkdirSync('dist',{recursive:true});
offlinePage(result,['src/app/opened-collection.tsx','src/app/app-shell.tsx','src/storage/next-repository.ts',
  'src/storage/next-bases-discovery.ts','switcher.jsx'],'TaskNotes','engine.wasm','dist/tasknotes.html');
