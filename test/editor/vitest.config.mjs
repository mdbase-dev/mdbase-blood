import {fileURLToPath} from 'node:url';
import {transformAsync} from '@babel/core';
import {defineConfig} from 'vitest/config';

const local=path=>fileURLToPath(new URL(path,import.meta.url));
export default defineConfig({
  define:{'import.meta.env.MDBASE_EDITOR_DIRECT_ORIGIN':'null'},
  resolve:{
    alias:[
      {find:/^(?:\.\.\/)+portal\/src\/record-link$/,replacement:local('./apps/portal/src/record-link.ts')},
      {find:/^(?:\.\.\/)+scripts\/lib\/managed-app-origins\.mjs$/,replacement:local('./scripts/lib/managed-app-origins.mjs')},
      ...(process.env.MDBASE_EDITOR_REFERENCE==='1'?[]:[{find:/^@mdbase-dev\/sdk\/testing$/,replacement:local('./ui-fixture.mjs')}]),
      {find:/^@mdbase-dev\/i18n$/,replacement:local('./packages/i18n/src/runtime.ts')},
      {find:/^@mdbase-dev\/i18n\/(.*)$/,replacement:local('./packages/i18n/src/')+'$1'},
      {find:/^@mdbase\/connect-ui\/(.*)$/,replacement:local('./packages/ui/')+'$1'},
    ],
    dedupe:['react','react-dom','@lingui/core','@lingui/react','@mdbase-dev/sdk','@codemirror/state','@codemirror/view'],
  },
  oxc:{jsx:{runtime:'automatic'}},
  plugins:[{
    name:'editor-messages',enforce:'pre',
    async transform(text,id){
      if(!/\.tsx?$/.test(id)||!text.includes('/macro'))return;
      const {code,map}=await transformAsync(text,{filename:id,babelrc:false,configFile:false,sourceMaps:true,
        plugins:[['@babel/plugin-syntax-typescript',{isTSX:id.endsWith('.tsx')}],'@lingui/babel-plugin-lingui-macro']});
      return {code,map};
    },
  }],
  test:{environment:'jsdom',restoreMocks:true,testTimeout:15000,setupFiles:['./src/test-setup.ts'],
    server:{deps:{inline:['@lingui/react']}},maxWorkers:1,fileParallelism:false},
});
