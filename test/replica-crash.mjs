// Instrument only the child. Its shipping store and planner are unchanged.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {loadEngine} from '../lib/node.mjs';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';
import {parse} from '../lib/engine.mjs';

const [file,backend,action,point]=process.argv.slice(2);
const engine=await loadEngine(backend);
const {packet,op}=parse(readFileSync(0,'utf8'));
const sample=new DatabaseSync(':memory:');
const statement=Object.getPrototypeOf(sample.prepare('SELECT 1'));
sample.close();
const exec=DatabaseSync.prototype.exec, run=statement.run;
let active=action==='create',writing=false;
function cut(phase) {
  if(active&&point===phase)process.kill(process.pid,'SIGKILL');
}
DatabaseSync.prototype.exec=function(sql){
  if(sql==='COMMIT' && writing)cut('before-commit');
  const result=exec.call(this,sql);
  if(sql==='BEGIN IMMEDIATE'){writing=true;cut('locked');}
  if(sql==='COMMIT' && writing){cut('committed');writing=false;}
  return result;
};
statement.run=function(...args){
  const result=run.apply(this,args);
  const sql=this.sourceSQL;
  if(sql.startsWith('INSERT INTO mdb_replica_seed'))cut('seed');
  if(sql.startsWith('INSERT INTO mdb_replica_state'))cut('state');
  if(sql.startsWith('INSERT INTO mdb_replica_entry'))cut('entry-'+args[0]);
  if(sql.startsWith('UPDATE mdb_replica_state'))cut('state');
  return result;
};
const db=action==='append'?new StoredReplicaLog(engine,file,{collection:'trips'}):
  new StoredReplica(engine,file,{collection:'trips',device:'a'});
active=true;
if(action==='submit')db.submit('one',op);
else if(action==='append')db.append(packet);
else if(action==='receive')db.receive(packet);
else if(action==='reject')db.offer();
throw Error('Did not encounter '+action+'/'+point);
