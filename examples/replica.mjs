// Two disposable workspaces and a private log. No background worker,
// remote service, credentials or network access.
import {mkdtempSync,copyFileSync,readFileSync,existsSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {loadEngine} from 'mdbase-blood/node';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplicaLog} from 'mdbase-blood/replica-store';

const native=await loadEngine('native'),wasm=await loadEngine('wasm');
const collection='survey',from='Tasks/Print maps.md',to='Tasks/Print survey maps.md';
const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??process.cwd(),'replica-demo-'));
const left=join(root,'camp'),right=join(root,'office'),file=join(root,'orders.sqlite');
let camp,office,log;
try{
  mkdirSync(join(left,'Tasks'),{recursive:true});mkdirSync(join(left,'_types'));mkdirSync(right);
  writeFileSync(join(left,'mdbase.yaml'),'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n');
  for(const path of [from,'_types/task.md'])copyFileSync(new URL('./tasks/'+path,import.meta.url),join(left,path));
  writeFileSync(join(left,'Route.md'),'See [[Print maps#Survey route|field maps]].\n');
  camp=ReplicaFolder.create(native,left,{device:'camp',collection});
  const {initial}=camp;
  const id=Object.keys(initial.ids).find(key=>initial.ids[key]===from);
  office=ReplicaFolder.create(wasm,right,{device:'office',collection,initial});
  log=new StoredReplicaLog(wasm,file,{collection,initial});
  // Both go offline. One edits Markdown in a plain editor, the other calls
  // the API. Only the rename asks to rewrite links in other documents.
  writeFileSync(join(right,from),readFileSync(join(right,from),'utf8').replace('status: open','status: done')
    .replace('around the creek.','above the new footbridge.'));
  const edit=office.capture();
  camp.submit('rename',{op:'rename',id,from,to,update_refs:true},{clock_ms:1798848000000,timezone:'UTC'});
  assert.equal(camp.pending,1);assert.equal(office.pending,1);assert.equal(log.head.seq,0);
  console.log('Offline, both folders have one pending edit.');
  console.log('Camp',readFileSync(join(left,'Route.md'),'utf8').trim());
  console.log('Office',office.asCollection().read(from).frontmatter.status,from);

  // Kill the connection after the append. Discard all process-local state.
  await assert.rejects(camp.sync({read:log.read.bind(log),append(packet){
    assert.equal(log.append(packet).status,'applied');
    throw Error('radio disconnected');
  }}),/radio disconnected/);
  assert.equal(camp.pending,1);
  console.log('Reply lost. Camp still has its edit, and the log contains one entry.');
  camp.close();office.close();log.close();
  log=new StoredReplicaLog(native,file,{collection});
  office=ReplicaFolder.open(native,right);
  camp=ReplicaFolder.open(wasm,left);
  // Office receives the rename and rebases its text. Camp recovers its
  // existing receipt rather than publishing a second rename.
  await office.sync(log,{limit:1});await camp.sync(log,{limit:1});await office.sync(log);
  assert.equal(log.head.seq,2);
  assert.equal(camp.receipt('rename').seq,1);
  assert.equal(office.receipt(edit.mutation).seq,2);
  const final=office.asCollection().read(to);
  assert.equal(final.frontmatter.status,'done');
  assert.match(final.document,/new footbridge/);
  assert.match(final.document,/# Keep the paper set in the car/);
  for(const folder of [left,right]){
    assert.equal(existsSync(join(folder,from)),false);
    assert.equal(readFileSync(join(folder,to),'utf8'),final.document);
    assert.match(readFileSync(join(folder,'Route.md'),'utf8'),/\[\[Print survey maps#Survey route\|field maps\]\]/);
  }
  assert.deepEqual(camp.view().confirmed,office.view().visible);
  assert.deepEqual(camp.view().dirty,[]);
  assert.equal(camp.pending+office.pending,0);
  assert.equal(camp.view().confirmed.ids[id],to);
  console.log('Both folders',to,final.frontmatter.status);
  console.log(final.body.trim());
  console.log('2 confirmed edits, 0 pending. Same record ID, link and file bytes.');
}finally{
  try{camp?.close();office?.close();log?.close();}
  finally{rmSync(root,{recursive:true,force:true});}
}
