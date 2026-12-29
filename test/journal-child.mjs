// Exercise actual filesystem transitions in a disposable child process.
// End it immediately AFTER the selected syscall, bypassing JS finally blocks.
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const [root,cut,phase] = process.argv.slice(2);
function stop(point) {
  if (point===cut) process.kill(process.pid,'SIGKILL');
}
const {renameSync,linkSync,unlinkSync} = fs;
fs.renameSync = (from,to)=>{
  renameSync(from,to);
  const file = basename(to);
  if (file==='.mdbase-blood-txn') stop('published');
  if (file.endsWith('.old')) stop('backup-'+file.split('.')[0]);
  if (file.startsWith('.mdbase-blood-retired-')) stop('retired');
};
fs.linkSync = (from,to)=>{
  linkSync(from,to);
  const file = basename(from);
  if (file.endsWith('.new')) stop('install-'+file.split('.')[0]);
  if (file.endsWith('.old')) stop('restore-'+file.split('.')[0]);
  if (basename(to)==='committed') stop('committed');
  if (basename(to).startsWith('recover-')) stop('recovery-claimed');
};
fs.unlinkSync = path=>{
  unlinkSync(path);
  if (path.endsWith('0.new')) stop('release-new');
  if (path.endsWith('0.old')) stop('release-old');
  if (path.endsWith('.md')) stop('recovery-unlink');
};
syncBuiltinESMExports();

const {loadEngine,openDirectory,recoverDirectory} = await import('../lib/node.mjs');
const {edit,options} = await import('./journal-operations.mjs');
const engine = await loadEngine('wasm');
if (phase==='recover') recoverDirectory(engine,root,{apply:true});
else if(phase==='migrate'||phase==='restore-migration') {
  const review=JSON.parse(fs.readFileSync(process.argv[5],'utf8'));
  openDirectory(engine,root).migration({mode:phase==='migrate'?'apply':'restore',review}).apply();
}else openDirectory(engine,root,options).plan(edit).apply();
throw Error('Missing crash point '+cut);
