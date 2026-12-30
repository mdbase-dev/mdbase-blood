import {fileURLToPath} from 'node:url';
import {transformAsync} from '@babel/core';
import {defineConfig} from 'vitest/config';

// Build the original Editor files, including the Lingui compile-time
// transform. The SDK and production modules have their original imports.
// Change only the tests' choice of fixture.
const testing=fileURLToPath(new URL('./editor-fixture.mjs',import.meta.url));
export default defineConfig({
  resolve:{alias:[{find:/^@mdbase-dev\/sdk\/testing$/,replacement:testing}]},
  plugins:[{
    name:'editor-messages',enforce:'pre',
    async transform(text,id){
      if(!id.endsWith('.ts')||!text.includes('@lingui/core/macro'))return;
      const {code,map}=await transformAsync(text,{filename:id,babelrc:false,configFile:false,sourceMaps:true,
        plugins:['@babel/plugin-syntax-typescript','@lingui/babel-plugin-lingui-macro']});
      return {code,map};
    },
  }],
  test:{environment:'node',testTimeout:30000,maxWorkers:1,fileParallelism:false},
});
