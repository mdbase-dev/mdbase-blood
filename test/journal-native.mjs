// Cross-host recovery using the unmodified Node and native release paths.
// The dedicated test root in journal_probe.blood intercepts actual host calls.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {once} from 'node:events';
import {chmodSync,cpSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {loadEngine,nextFiles,openDirectory,recoverDirectory} from '../lib/node.mjs';
import {acquireHost} from '../lib/host-lock.mjs';
import {edit,options,target} from './journal-operations.mjs';

const engine=await loadEngine();
const cli=process.env.MDBASE_DEV ? 'build/dev':'build/mdbase';
const probe='build/journal-probe';
const active='.mdbase-blood-txn';
const writerStops=['published','backup-0','install-0','backup-1','install-1','backup-2','install-3','committed','release-new','retired'];
const recoveryStops=['recovery-claimed','recovery-unlink','restore-2','restore-1','restore-0','release-old','retired'];
const committed=cut=>['committed','release-new','retired'].includes(cut);
const clean={status:'clean',steps:[],applied:false};
function fixture(t) {
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','native-recover-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  cpSync('examples/tasks',root,{recursive:true});
  chmodSync(join(root,target),0o640);
  const {files,plan}=openDirectory(engine,root,options);
  const proposed=plan(edit);
  assert.equal(proposed.valid,true);
  assert.equal(Object.keys(proposed.changes).length,4);
  return {root,prior:files,next:nextFiles(files,proposed)};
}
function run(cmd,args,env={}) {
  const child=spawnSync(cmd,args,{encoding:'utf8',timeout:30000,
    env:{...process.env,MDBASE_TEST_FAIL_BEFORE:'',MDBASE_TEST_KILL_AFTER:'',MDBASE_TEST_PAUSE:'',...env}});
  if(child.error)throw child.error;
  return child;
}
function argsFor(root,phase) {
  return ['-C',root,...(phase==='recover'?['recover']:['run',JSON.stringify(edit.map(op=>({
    ...op,clock:options.now(),seed:options.seed()
  })))]),'--apply'];
}
function stop(writer,root,cut,phase='commit') {
  const child=writer==='native'?run(probe,argsFor(root,phase),{MDBASE_TEST_KILL_AFTER:cut}):
    run(process.execPath,['test/journal-child.mjs',root,cut,phase]);
  assert.equal(child.signal,'SIGKILL',writer+' '+phase+' '+cut+' '+child.stderr);
}
function nativeRecover(root,apply=false) {
  const child=run(cli,['-C',root,'recover',...(apply?['--apply']:[])]);
  assert.equal(child.status,0,child.stderr);
  return JSON.parse(child.stdout);
}
function recover(root,host,expected,kind) {
  const preview=recoverDirectory(engine,root);
  assert.equal(preview.status,kind);
  assert.deepEqual(nativeRecover(root),preview);
  const applied=host==='native'?nativeRecover(root,true):recoverDirectory(engine,root,{apply:true});
  assert.deepEqual(applied,{...preview,applied:kind!=='clean'});
  assert.equal(existsSync(join(root,active)),false);
  assert.deepEqual(openDirectory(engine,root).files,expected);
  assert.equal(statSync(join(root,target)).mode&0o777,0o640);
  for(const path of Object.keys(expected)) assert.equal(statSync(join(root,path)).nlink,1);
  assert.deepEqual(nativeRecover(root,true),clean);
  assert.deepEqual(recoverDirectory(engine,root,{apply:true}),clean);
}
for (const [writer,other] of [['native','node'],['node','native']]) {
  test(writer+' writer interrupted at 10 transitions, '+other+' recovery',t=>{
    for(const cut of writerStops) {
      const {root,prior,next}=fixture(t);
      stop(writer,root,cut);
      const expected=committed(cut)?next:prior;
      const kind=cut==='retired'?'clean':committed(cut)?'committed':'interrupted';
      recover(root,other,expected,kind);
    }
  });
  test(writer+' writer then interrupted '+other+' recovery at 7 transitions',t=>{
    for(const cut of recoveryStops) {
      const {root,prior}=fixture(t);
      stop(writer,root,'install-3');
      stop(other,root,cut,'recover');
      recover(root,writer,prior,cut==='retired'?'clean':'interrupted');
    }
  });
}
test('native rollback and cleanup after a rejected I/O operation',t=>{
  for(const cut of writerStops) {
    const {root,prior,next}=fixture(t);
    const child=run(probe,argsFor(root,'commit'),{MDBASE_TEST_FAIL_BEFORE:cut});
    assert.equal(child.status,2,cut+' '+child.stderr);
    const recorded=cut==='retired'||cut==='release-new';
    if(recorded) assert.match(child.stderr,/Commit recorded/);
    else {
      assert.doesNotMatch(child.stderr,/Rollback stopped/,cut+' '+child.stderr);
      assert.equal(existsSync(join(root,'Z')),false,cut);
      assert.deepEqual(readdirSync(root).filter(name=>name.startsWith('.mdbase-blood-')),[]);
    }
    recover(root,'node',recorded?next:prior,recorded?'committed':'clean');
  }
});
test('native process can resume after an ordinary recovery I/O failure',t=>{
  for(const cut of recoveryStops) {
    const {root,prior}=fixture(t);
    stop('native',root,'install-3');
    const child=run(probe,argsFor(root,'recover'),{MDBASE_TEST_FAIL_BEFORE:cut});
    assert.equal(child.status,2,cut+' '+child.stderr);
    recover(root,'native',prior,'interrupted');
  }
});
test('only the separate probe executable wires the interruption layer',t=>{
  for(const key of ['MDBASE_TEST_KILL_AFTER','MDBASE_TEST_FAIL_BEFORE','MDBASE_TEST_PAUSE']) {
    assert.ok(!readFileSync(cli).includes(key),key);
  }
  const {root,next}=fixture(t);
  const result=run(cli,argsFor(root,'commit'),{MDBASE_TEST_KILL_AFTER:'published',MDBASE_TEST_FAIL_BEFORE:'committed'});
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).applied.length,4);
  recover(root,'native',next,'clean');
});

async function duringPause(root,phase,point,callback,args=argsFor(root,phase)) {
  const child=spawn(probe,args,{timeout:30000,env:{
    ...process.env,MDBASE_TEST_KILL_AFTER:'',MDBASE_TEST_FAIL_BEFORE:'',MDBASE_TEST_PAUSE:point
  }});
  const closed=once(child,'close');
  let stderr='';
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  try {
    const response=await Promise.race([once(child.stdout,'data'),closed]);
    assert.equal(String(response[0]),'paused\n',point+' '+stderr);
    callback();
  } finally {
    child.stdin.end('continue\n');
    await closed;
  }
  assert.equal(child.exitCode,2,point+' '+stderr);
  return stderr;
}
for(const owner of ['library','obsidian','invalid descriptor','unowned lock']) {
  test('standalone and Node respect '+owner+' during commit and recovery',t=>{
    const {root,prior,next}=fixture(t);
    const leased=acquireHost(root);
    t.after(leased.close);
    const json=join(root,'.mdbase','host.json');
    if(owner==='obsidian'||owner==='invalid descriptor') {
      leased.close();
      writeFileSync(json,owner==='obsidian'?JSON.stringify({host:'obsidian',since_ms:1,heartbeat_ms:1}):'{}');
    }
    if(owner==='unowned lock')unlinkSync(json);
    const descriptor=()=>existsSync(json)?readFileSync(json,'utf8'):null;
    const original=descriptor();
    const write=()=>openDirectory(engine,root,options).plan(edit).apply();
    assert.throws(write,{code:'already_hosted'});
    const blocked=run(cli,argsFor(root,'commit'));
    assert.equal(blocked.status,2,blocked.stderr);
    assert.match(blocked.stderr,/already hosted/);
    assert.deepEqual(openDirectory(engine,root).files,prior);
    assert.equal(descriptor(),original);
    leased.close();
    if(existsSync(json))unlinkSync(json);

    // An owner that started after a writer died can prevent repair. Preview
    // remains read-only on both hosts and no additional claim should appear.
    stop('node',root,'install-1');
    const recovering=acquireHost(root);
    t.after(recovering.close);
    const plan=nativeRecover(root,false);
    assert.equal(plan.status,'interrupted');
    assert.deepEqual(recoverDirectory(engine,root),plan);
    assert.throws(()=>recoverDirectory(engine,root,{apply:true}),{code:'already_hosted'});
    const paused=run(cli,argsFor(root,'recover'));
    assert.equal(paused.status,2,paused.stderr);
    assert.match(paused.stderr,/already hosted/);
    assert.equal(readdirSync(join(root,active)).some(k=>k.startsWith('recover-')),false);
    recovering.close();
    recover(root,owner==='library'?'node':'native',prior,'interrupted');
    if(owner==='library')write();
    else {
      const after=run(cli,argsFor(root,'commit'));
      assert.equal(after.status,0,after.stderr);
    }
    assert.equal(descriptor(),null);
    assert.deepEqual(openDirectory(engine,root).files,next);
  });
}

test('native writer owns the advertised lock until rollback and refuses a descriptor change',async t=>{
  const {root,prior}=fixture(t);
  acquireHost(root).close();
  const json=join(root,'.mdbase','host.json');
  const announcement=JSON.stringify({host:'obsidian',since_ms:1,heartbeat_ms:2});
  const reason=await duringPause(root,'commit','install-0',()=>{
    assert.throws(()=>acquireHost(root,true),{code:'already_hosted'});
    writeFileSync(json,announcement);
  });
  assert.match(reason,/already hosted/);
  assert.equal(readFileSync(json,'utf8'),announcement);
  assert.deepEqual(openDirectory(engine,root).files,prior);
});

for(const wait of ['pending','claim']) {
  test('native recovery paused at '+wait+' refuses a replacement transaction',async t=>{
    const {root,prior}=fixture(t);
    stop('node',root,'install-1');
    const initial=nativeRecover(root);
    let next;
    await duringPause(root,'recover',wait,()=>{
      recoverDirectory(engine,root,{apply:true});
      stop('node',root,'backup-0');
      next=recoverDirectory(engine,root);
    });
    assert.notEqual(next.id,initial.id);
    assert.deepEqual(nativeRecover(root),next);
    assert.deepEqual(readdirSync(join(root,active)).filter(name=>/^(recover|pending)-/.test(name)),[]);
    recover(root,'node',prior,'interrupted');
  });
}
test('native writer rechecks the whole collection once published',async t=>{
  const {root,prior}=fixture(t);
  const config=prior['mdbase.yaml']+'\n# Changed while acquiring the lock.\n';
  const reason=await duringPause(root,'commit','published',()=>{
    assert.throws(()=>openDirectory(engine,root),/Busy/);
    assert.throws(()=>recoverDirectory(engine,root,{apply:true}),/Busy/);
    assert.equal(run(cli,['-C',root,'recover','--apply']).status,2);
    assert.equal(run(cli,argsFor(root,'commit')).status,2);
    writeFileSync(join(root,'mdbase.yaml'),config);
  });
  assert.match(reason,/changed/);
  const expected=Object.assign(Object.create(null),prior,{'mdbase.yaml':config});
  recover(root,'native',expected,'clean');
});

function migrationFixture(t,phase){
  const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','migration-recover-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'library'),approval=join(dir,'review.json');
  cpSync('examples/legacy',root,{recursive:true});
  const old=openDirectory(engine,root);
  const {apply,...review}=old.migration();
  assert.ok(review.valid);
  writeFileSync(approval,JSON.stringify(review));
  if(phase==='restore-migration')old.migration({mode:'apply',review}).apply();
  const db=openDirectory(engine,root);
  const proposed=db.migration({mode:phase==='migrate'?'apply':'restore',review});
  assert.ok(proposed.valid);
  return {root,approval,prior:db.files,next:nextFiles(db.files,proposed),backup:review.confirmation.backup_path,
    args:['-C',root,phase,'--review',approval,'--apply']};
}

for(const writer of ['native','node'])for(const phase of ['migrate','restore-migration']){
  const cuts=phase==='migrate'?
    ['published','install-0','backup-1','install-1','backup-2','install-2','backup-3','install-3','committed','release-new','retired']:
    ['published','backup-0','install-0','backup-1','install-1','backup-2','install-2','committed','release-new','retired'];
  test(writer+' '+phase+' interrupted at '+cuts.length+' transitions and recovered by the other host',t=>{
    for(const cut of cuts){
      const {root,approval,prior,next,args,backup}=migrationFixture(t,phase);
      const child=writer==='native'?run(probe,args,{MDBASE_TEST_KILL_AFTER:cut}):
        run(process.execPath,['test/journal-child.mjs',root,cut,phase,approval]);
      const label=writer+' '+phase+' '+cut+' '+child.stderr;
      assert.equal(child.signal,'SIGKILL',label);
      if(phase==='migrate'&&cut!=='published')assert.equal(readFileSync(join(root,backup),'utf8'),next[backup],label);
      const state=committed(cut)?next:prior;
      const expected=cut==='retired'?'clean':committed(cut)?'committed':'interrupted';
      const plan=nativeRecover(root);
      assert.equal(plan.status,expected,label);
      assert.deepEqual(plan,recoverDirectory(engine,root));
      if(writer==='node')nativeRecover(root,true);
      else recoverDirectory(engine,root,{apply:true});
      assert.deepEqual(openDirectory(engine,root).files,state,label);
      assert.deepEqual(nativeRecover(root),clean);
      for(const key of Object.keys(state))assert.equal(statSync(join(root,key)).nlink,1,key);
    }
  });
}

for(const phase of ['migrate','restore-migration']){
  test('post-write '+phase+' verification rolls back all definitions when a note changes during installation',async t=>{
    const {root,args,prior}=migrationFixture(t,phase);
    const key='Reading/The Waves.mdx',edited=prior[key]+'An edit from another program.\n';
    const message=await duringPause(root,phase,phase==='migrate'?'install-3':'install-2',()=>{
      writeFileSync(join(root,key),edited);
    },args);
    assert.match(message,/Post-migration verification failed/);
    assert.doesNotMatch(message,/Rollback stopped/);
    assert.deepEqual({...openDirectory(engine,root).files},{...prior,[key]:edited});
    assert.deepEqual(nativeRecover(root,true),clean);
  });
}
