import { test } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadEngine, openDirectory, recoverDirectory, nextFiles } from '../lib/node.mjs';
import { edit, options, target, referer } from './journal-operations.mjs';

const engine = await loadEngine();
const active = '.mdbase-blood-txn';
function fixture(t) {
  // The journal canonicalizes its root. Match it in the interleaving hooks
  // and give symlink targets an absolute path even for a relative test dir.
  const root = realpathSync(mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','recover-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  cpSync('examples/tasks',root,{recursive:true});
  const {files,plan} = openDirectory(engine,root,options);
  const proposed = plan(edit);
  assert.equal(proposed.valid,true);
  assert.equal(Object.keys(proposed.changes).length,4);
  return {root,prior:files,next:nextFiles(files,proposed)};
}
function stop(root,cut,phase='commit') {
  const child = spawnSync(process.execPath,['test/journal-child.mjs',root,cut,phase],{
    encoding:'utf8',timeout:30000,
  });
  assert.equal(child.error,undefined);
  assert.equal(child.signal,'SIGKILL',child.stderr);
}
function cli(root,...options) {
  const result = spawnSync(process.execPath,['bin/mdbase-blood.mjs','-C',root,'recover',...options],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

test('a killed multi-file writer rolls back before its marker, keeps all files after it',t=>{
  for (const cut of ['published','backup-0','install-0','backup-1','install-1','backup-2','install-3','committed','release-new','retired']) {
    const {root,prior,next} = fixture(t);
    stop(root,cut);
    if (cut!=='retired') {
      assert.throws(()=>openDirectory(engine,root),/Busy or interrupted/);
      const plan = recoverDirectory(engine,root);
      assert.equal(plan.status,['committed','release-new'].includes(cut)?'committed':'interrupted',cut);
      assert.equal(plan.applied,false);
      assert.ok(existsSync(join(root,active)));
      const result = recoverDirectory(engine,root,{apply:true});
      assert.deepEqual(result,{...plan,applied:true});
    }
    assert.equal(recoverDirectory(engine,root).status,'clean',cut);
    const actual = openDirectory(engine,root).files;
    assert.deepEqual(actual,['committed','release-new'].includes(cut) || cut==='retired'?next:prior,cut);
    assert.equal(statSync(join(root,target)).nlink,1);
    const again = openDirectory(engine,root,options).plan({op:'update',path:target,body:'Recovered'});
    assert.deepEqual(again.apply(),[target]);
  }
});

test('a killed recovery can itself be recovered before and after replacing a record',t=>{
  for(const cut of ['recovery-claimed','recovery-unlink','restore-2','restore-1','restore-0','release-old','retired']) {
    const {root,prior} = fixture(t);
    stop(root,'install-3');
    stop(root,cut,'recover');
    const report = recoverDirectory(engine,root,{apply:true});
    assert.equal(report.status,cut==='retired'?'clean':'interrupted');
    assert.deepEqual(openDirectory(engine,root).files,prior,cut);
  }
});

test('the CLI can inspect and recover once, including through the native engine',t=>{
  const {root,prior} = fixture(t);
  stop(root,'install-1');
  const preview = cli(root,'--compact');
  assert.equal(preview.applied,false);
  assert.equal(preview.steps.filter(s=>s.action==='replace').length,2);
  assert.ok(existsSync(join(root,active)));
  assert.deepEqual(cli(root,'--native','--apply'),{...preview,applied:true});
  assert.deepEqual(openDirectory(engine,root).files,prior);
  assert.deepEqual(cli(root,'--apply'),{status:'clean',steps:[],applied:false});
});

test('recovery checks every path before undoing any edit',t=>{
  for (const how of ['external','same bytes','symlink','live','corrupt','extra','damage']) {
    const {root} = fixture(t);
    stop(root,'install-1');
    const file = join(root,target), restored = join(root,referer);
    const manifest = join(root,active,'manifest.json');
    const original = readFileSync(file);
    const unaffected = readFileSync(restored);
    if (how==='external') writeFileSync(file,'Another editor');
    if (how==='same bytes' || how==='symlink') {
      renameSync(file,file+'.elsewhere');
      if (how==='symlink') symlinkSync(file+'.elsewhere',file);
      else writeFileSync(file,original);
    }
    if (how==='live' || how==='corrupt') {
      const journal = JSON.parse(readFileSync(manifest));
      if (how==='live') journal.owner.pid=process.pid;
      else journal.entries[0].name='../outside.md';
      writeFileSync(manifest,JSON.stringify(journal));
    }
    if (how==='extra') writeFileSync(join(root,active,'unrelated'),'hands off');
    if (how==='damage') writeFileSync(join(root,active,'0.old'),'truncated');
    const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
    const native=spawnSync(binary,['-C',root,'recover','--apply'],{encoding:'utf8',timeout:10000});
    assert.equal(native.status,2,how+' '+native.stderr);
    assert.match(native.stderr,/changed|Busy|Unsafe/,how);
    assert.throws(()=>recoverDirectory(engine,root,{apply:true}),/changed|Busy|Unsafe/,how);
    assert.deepEqual(readFileSync(restored),unaffected,how);
    assert.ok(existsSync(join(root,active,'0.old')));
    assert.deepEqual(readFileSync(file),how==='external'?Buffer.from('Another editor'):original,how);
  }
});

for (const method of ['openSync','linkSync']) {
  test('a delayed recovery never claims a replacement journal at '+method,t=>{
    const {root,prior} = fixture(t);
    stop(root,'install-1');
    const first = recoverDirectory(engine,root);
    let second;
    let paused = false;
    const original = fs[method];
    // Pause a recovering process at each side of writing its pending owner.
    // Let a rival finish the first recovery, then interrupt a *new* writer.
    fs[method] = (file,...args)=>{
      if (!paused && typeof file==='string' && file.startsWith(join(root,active,'pending-'))) {
        paused = true;
        recoverDirectory(engine,root,{apply:true});
        stop(root,'backup-0');
        second = recoverDirectory(engine,root);
      }
      return original(file,...args);
    };
    syncBuiltinESMExports();
    try { assert.throws(()=>recoverDirectory(engine,root,{apply:true})); }
    finally {
      fs[method]=original;
      syncBuiltinESMExports();
    }
    assert.ok(second);
    assert.notEqual(second.id,first.id);
    assert.deepEqual(recoverDirectory(engine,root),second);
    assert.deepEqual(recoverDirectory(engine,root,{apply:true}),{...second,applied:true});
    assert.deepEqual(openDirectory(engine,root).files,prior);
  });
}
