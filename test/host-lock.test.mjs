import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {acquireHost} from '../lib/host-lock.mjs';
import {hostRoot} from '../lib/local-root.mjs';
import {loadEngine} from '../lib/node.mjs';

const engine=await loadEngine();
const read=path=>readFileSync(path,'utf8');
function fixture(t) {
  const base=realpathSync(mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','host-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const root=join(base,'notes');
  const dir=join(root,'.mdbase');
  return {root,base,dir,lock:join(dir,'host.lock'),json:join(dir,'host.json')};
}

test('init writes a quoted config and the standard guide exactly once',t=>{
  const {root,lock,json}=fixture(t);
  const file=join(root,'mdbase.yaml'), guide=join(root,'_mdbase/README.md');
  assert.throws(()=>hostRoot(engine,root),{code:'not_a_collection'});
  assert.equal(existsSync(root),false);
  assert.throws(()=>hostRoot(engine,root,{timezone:'bad/nope'}),{code:'io'});
  assert.equal(existsSync(json),false);
  assert.equal(existsSync(file),false);
  const h=hostRoot(engine,root,{name:'Tricky"\nname',timezone:'UTC'});
  t.after(h.close);
  const config=read(file);
  assert.equal(config,'spec_version: "0.3.0"\nname: "Tricky\\"\\nname"\nsettings:\n  types_folder: _mdbase/types\n  contracts_folder: _mdbase/contracts\n  timezone: "UTC"\n');
  assert.equal(read(guide),read('templates/mdbase/README.md'));
  const ino=statSync(lock).ino;
  assert.equal(JSON.parse(read(json)).pid,process.pid);
  assert.throws(()=>acquireHost(root,true),{code:'already_hosted',host:'library'});
  h.close();
  h.close();
  assert.equal(existsSync(json),false);
  writeFileSync(guide,'personal');
  hostRoot(engine,root,{name:'other'}).close();
  assert.equal(read(file),config);
  assert.equal(read(guide),'personal');
  assert.equal(statSync(lock).ino,ino);
});

test('an unreadable or stale descriptor protects a vault without an OS lock',t=>{
  const {root,dir,json}=fixture(t);
  mkdirSync(dir,{recursive:true});
  const obsidian=JSON.stringify({host:'obsidian',since_ms:1,heartbeat_ms:2});
  for(const text of ['broken','{}',' '.repeat(4097),obsidian]){
    writeFileSync(json,text);
    const stale=text===obsidian;
    assert.throws(()=>hostRoot(engine,root,{}),{code:'already_hosted',host:stale?'obsidian':null,stale});
    assert.equal(read(json),text);
    assert.equal(existsSync(join(root,'mdbase.yaml')),false);
  }
  const h=hostRoot(engine,root,{},{takeOver:true});
  t.after(h.close);
  assert.equal(JSON.parse(read(json)).host,'library');
  writeFileSync(json,obsidian);
  assert.throws(h.check,{code:'already_hosted',host:'obsidian'});
  assert.throws(()=>acquireHost(root,true),{code:'already_hosted'});
  h.close();
  assert.equal(read(json),obsidian);
});

test('losing the lock inode or descriptor never removes a replacement',t=>{
  const {root,lock,json}=fixture(t);
  const h=hostRoot(engine,root,{});
  t.after(h.close);
  renameSync(json,json+'.old');
  writeFileSync(json,read(json+'.old'));
  assert.throws(h.check,{code:'already_hosted'});
  h.close();
  assert.ok(existsSync(json));
  const fresh=acquireHost(root);
  t.after(fresh.close);
  renameSync(lock,lock+'.old');
  assert.throws(fresh.check,{code:'already_hosted'});
  fresh.close();
  assert.ok(existsSync(json));
});

test('never truncate a linked lock or write through a metadata symlink',t=>{
  const {root,base,dir,lock,json}=fixture(t);
  mkdirSync(dir,{recursive:true});
  const other=join(base,'other');
  writeFileSync(other,'user data');
  for(const target of [lock,json,join(root,'mdbase.yaml')]){
    for(const makeLink of [linkSync,symlinkSync]){
      makeLink(other,target);
      assert.throws(()=>hostRoot(engine,root,{},{takeOver:true}),{code:'invalid_path'});
      assert.equal(read(other),'user data');
      unlinkSync(target);
    }
  }
  symlinkSync(base,join(root,'_mdbase'));
  assert.throws(()=>hostRoot(engine,root,{}),{code:'invalid_path'});
  assert.equal(existsSync(join(root,'mdbase.yaml')),false);
  assert.equal(existsSync(join(base,'README.md')),false);
  rmSync(dir,{recursive:true});
  symlinkSync(base,dir);
  assert.throws(()=>acquireHost(root,true),{code:'invalid_path'});
  assert.equal(existsSync(join(base,'host.lock')),false);
});
