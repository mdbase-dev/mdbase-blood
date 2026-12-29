// Kill this process at actual SQLite boundaries. Hook the built-in module
// in this child only, leaving the shipping store and both engines unmodified.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {openHistoryStore} from '../lib/store.mjs';

const [path,backend,mode,point]=process.argv.slice(2);
const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const example=JSON.parse(readFileSync('examples/planner.json','utf8'));
const probe=new DatabaseSync(':memory:');
const statement=Object.getPrototypeOf(probe.prepare('SELECT 1'));
probe.close();
const exec=DatabaseSync.prototype.exec,run=statement.run;
let active=mode==='create';
function cut(phase){
  if(active && phase===point)process.kill(process.pid,'SIGKILL');
}
DatabaseSync.prototype.exec=function(sql){
  if(sql==='COMMIT')cut('before-commit');
  const reply=exec.call(this,sql);
  if(sql==='COMMIT')cut('committed');
  if(sql==='BEGIN IMMEDIATE')cut('locked');
  return reply;
};
statement.run=function(...args){
  const reply=run.apply(this,args);
  const sql=this.sourceSQL;
  if(sql.startsWith('INSERT INTO mdb_edits'))cut('receipt');
  if(sql.startsWith('INSERT INTO mdb_conflicts'))cut('conflict');
  if(sql.startsWith('UPDATE mdb_conflicts'))cut('dismissed');
  if(sql.startsWith('UPDATE mdb_history'))cut('head');
  if(sql.startsWith('INSERT INTO mdb_initial'))cut('seed');
  if(sql.startsWith('INSERT INTO mdb_history'))cut('created');
  if(sql.startsWith('INSERT OR REPLACE INTO mdb_checkpoint'))cut('snapshot');
  return reply;
};

const db=await openHistoryStore(path,{backend,executable,wasm:readFileSync(executable+'.wasm'),initial:example.state});
active=true;
if(mode==='edit')await db.extend(example.mutations,{key:'plan',ifVersion:0});
if(mode==='dismiss')await db.submit({op:'conflict_dismiss',id:'walk',mutation:'plan'},{key:'done',ifVersion:4});
if(mode==='snapshot')await db.saveCheckpoint();
await db.close();
throw Error('Did not reach '+mode+'/'+point);
