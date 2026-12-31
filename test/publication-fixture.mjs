import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import {chmodSync,existsSync,lstatSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import {openLibraryProcess} from '../lib/library-process.mjs';
import {LocalFolder} from '../lib/local-folder.mjs';

const edit={ops:[{op:'update',target:'A.md',body:'saved\n'}]};
const path=root=>join(root,'A.md');
const database=root=>join(root,'.mdbase','blood','blood-v1.sqlite');
const journal=root=>join(root,'.mdbase-blood-txn');
const sqlite={commitMode:'sqlite'};
const open=(backend,root,options={},init=null)=>backend==='standalone'
  ?openLibraryProcess(root,init,options):LocalFolder.open(root,init,{...options,backend});
async function use(backend,root,run,options,init) {
  const c=await open(backend,root,options,init);
  try{return await run(c);}finally{await c.close();}
}
async function batch(c,...ops) {
  const result=await c.call('batch',{ops});
  assert.ok(result.ok,JSON.stringify(result));
  return result.ok;
}
async function fixture(backend,mode,run) {
  const root=mkdtempSync(resolve(process.env.MDBASE_TEST_DIR||'build','publication-'));
  try{
    const [a,b]=await use(backend,root,c=>batch(c,
      {op:'create',path:'A.md',body:'original\n'},{op:'create',path:'B.md',body:'other\n'}),
      {...sqlite,stateJournal:mode},{timezone:'UTC'});
    chmodSync(path(root),0o600);
    const initial=snapshot(root);
    assert.equal(initial.mode,mode);
    await run({root,a,b,initial});
  }finally{rmSync(root,{force:true,recursive:true});}
}
function snapshot(root){
  const db=new DatabaseSync(database(root));
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('SELECT * FROM pending').get(),undefined);
    const {token}=db.prepare('SELECT token FROM local_publication WHERE singleton=1').get();
    assert.match(token,/^[0-9a-f]{64}$/);
    return {token,mode:db.prepare('PRAGMA journal_mode').get().journal_mode,
      rows:db.prepare('SELECT id,path,revision,file_id FROM records ORDER BY path').all()};
  }finally{db.close();}
}
function kill(root,backend,cut,recover=false) {
  const real=backend==='standalone';
  const env={...process.env,MDBASE_TEST_KILL_AFTER:cut,MDBASE_TEST_COMMIT_MODE:recover?'journal':'sqlite'};
  const args=real?[root,recover?'get':'batch',JSON.stringify(recover?{target:'A.md'}:edit)]
    :['--no-warnings','test/journal-child.mjs',root,cut,recover?'publication-recover':'publication',backend];
  const result=spawnSync(real?'build/host-probe':process.execPath,args,{timeout:30000,env,encoding:'utf8'});
  assert.ifError(result.error);
  assert.equal(result.signal,'SIGKILL',cut+' '+result.stderr);
}
function evidence(root) {
  assert.equal(existsSync(join(journal(root),'committed')),false);
  const record=JSON.parse(readFileSync(join(journal(root),'manifest.json')));
  assert.equal(record.version,4);
  assert.match(record.previous,/^[a-f0-9]{64}$/);
  assert.deepEqual(record.entries.map(e=>e.name),['A.md']);
}
async function check(f,backend,committed) {
  const {a,b,root,initial}=f;
  const expected=committed?'saved\n':a.body;
  await use(backend,root,async c=>{
    const row=(await c.call('get',{target:{id:a.id}})).ok;
    assert.equal(row?.id,a.id);
    assert.equal(row?.path,'A.md');
    assert.equal(row?.body,expected);
    assert.equal(row.revision===a.revision,!committed);
    assert.equal((await c.call('get',{target:b})).ok?.body,b.body);
    assert.equal(existsSync(journal(root)),false);
    assert.equal(readFileSync(path(root),'utf8'),expected);
    assert.equal(lstatSync(path(root)).mode&0o777,0o600);
    assert.equal(lstatSync(path(root)).nlink,1);
  });
  const done=snapshot(root);
  assert.equal(done.mode,initial.mode);
  assert.equal(done.rows[0].id,a.id);
  assert.equal(done.rows[0].revision===a.revision,!committed);
  assert.deepEqual(done.rows[1],initial.rows[1]);
  return done;
}

export {edit,path,database,journal,sqlite,open,use,batch,fixture,snapshot,kill,evidence,check};
