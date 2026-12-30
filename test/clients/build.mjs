import {build} from 'esbuild';
import {basename,resolve} from 'node:path';

const base={platform:'node',target:'node22',format:'esm',bundle:true,packages:'external',
  sourcemap:'inline',logLevel:'warning'};
// The apps supply the repository code. The outer account chooser and worker
// launcher are outside the test. Inject the application's ready connection at
// createMdbase only. Leave the actual SDK and its codecs external to esbuild.
await build({...base,entryPoints:['obsidian/page.ts'],outfile:'page.mjs',
  define:{__MDBASE_ENVIRONMENT__:'"production"'},
  banner:{js:`import { frame } from './frame.mjs';
const { window, parent, location, navigator, isSecureContext } = frame();`},
  plugins:[{name:'borrow-connection',setup(build){
    build.onResolve({filter:/^@mdbase-dev\/sdk$/},args=>{
      if(basename(args.importer)==='page.ts')return {path:resolve('frame.mjs'),external:true};
    });
  }}],
});
await build({...base,
  entryPoints:['reader/native-files.ts','reader/borrowed-records.ts','writer/next-records.ts'],
  outdir:'.',outExtension:{'.js':'.mjs'},entryNames:'[name]',
});
