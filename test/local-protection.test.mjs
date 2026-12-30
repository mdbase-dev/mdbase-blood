// These cases are intentionally larger than the small-folder fallback.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {Collection} from 'mdbase-blood/local';

function fixture(t,n=193){
  const root=fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','protection-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const path=relative=>join(root,relative);
  fs.writeFileSync(path('mdbase.yaml'),'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n');
  fs.mkdirSync(path('inside'));
  for(let i=0;i<n;i++)fs.writeFileSync(path('inside/'+i+'.md'),'title '+i+'\n');
  return {root,path};
}
const mapped=String.raw`
import mmap,sys
with open(sys.argv[1],'r+b') as f, mmap.mmap(f.fileno(),0) as m:
    m[0:5]=b'first'  # fault in the page and mark it writable
    print('ready',flush=True)
    if sys.stdin.readline():
        m[0:5]=b'later'
        print('written',flush=True)
        sys.stdin.readline()
`;
function signature(path){
  const {dev,ino,size,mtimeNs,ctimeNs}=fs.statSync(path,{bigint:true});
  return [dev,ino,size,mtimeNs,ctimeNs];
}
const canMap=process.platform==='linux'&&spawnSync('python3',['-c','import mmap']).status===0;
for(const backend of process.env.MDBASE_TEST_STANDALONE?['standalone']:['native','wasm']){
  test(backend+' rejects a mapped edit to an unrelated note during a protected save',
    {skip:!canMap,timeout:60000},async t=>{
    const {path,root}=fixture(t);
    const other=path('inside/190.md');
    const writer=spawn('python3',['-u','-c',mapped,other],{stdio:['pipe','pipe','inherit']});
    const done=new Promise((resolve,reject)=>{
      writer.on('error',reject);
      writer.on('exit',resolve);
    });
    t.after(async()=>{writer.stdin.end();await done;});
    const lines=createInterface({input:writer.stdout})[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value,'ready');
    const db=await Collection.open(root,{backend});
    t.after(()=>db.close());
    const row=await db.get('inside/0.md');
    assert.equal((await db.get('inside/190.md')).body,'first 190\n');
    await db.update(row,{body:'accepted\n'});
    const before=signature(other);
    writer.stdin.write('write\n');
    assert.equal((await lines.next()).value,'written');
    const after=signature(other);
    assert.equal(fs.readFileSync(other,'utf8'),'later 190\n');
    // Linux often leaves *both* nanosecond timestamps unchanged on a second
    // store to a writable page. The kernel is also allowed to update them.
    t.diagnostic('inode, size, mtime and ctime unchanged = '+before.every((n,i)=>n===after[i]));
    await assert.rejects(db.update(row,{body:'uncommitted\n'}),{code:'conflict'});
    assert.equal(fs.readFileSync(path('inside/0.md'),'utf8'),'accepted\n');
    assert.equal(fs.readFileSync(other,'utf8'),'later 190\n');
    assert.equal((await db.get(row)).body,'accepted\n');
    assert.equal(fs.existsSync(path('.mdbase-blood-txn')),false);
    assert.equal((await db.get('inside/190.md')).body,'later 190\n');
  });
  test(backend+' reopens, rebinds and protects content after copies, replacements and a move',async t=>{
    const {path,root}=fixture(t,1031);
    let db;
    t.after(async()=>{await db?.close();});
    db=await Collection.open(root,{backend});
    const exists=await db.get('inside/1000.md'),move=await db.get('inside/0.md');
    const old=await db.get('inside/1.md');
    await db.rename(move,'inside/name.md');
    await db.close();db=undefined;
    // Equal document bytes must not override an existing name or steal IDs.
    fs.copyFileSync(path(exists.path),path('swap'));
    fs.renameSync(path('swap'),path(old.path));
    fs.copyFileSync(path(old.path),path('copy.md'));
    fs.renameSync(path('inside/name.md'),path('moved.md'));
    db=await Collection.open(root,{backend});
    assert.equal((await db.get(exists)).path,exists.path);
    assert.equal((await db.get(old)).path,old.path);
    assert.equal((await db.get(old)).body,exists.body);
    assert.equal((await db.get(move)).path,'moved.md');
    assert.equal((await db.get('inside/name.md')).id,move.id);
    const copy=await db.get('copy.md');
    assert(![old.id,exists.id,move.id].includes(copy.id));
    await db.update(copy,{body:'fresh\n'});
    await db.close();db=undefined;
    db=await Collection.open(root,{backend});
    assert.equal((await db.get('inside/name.md')).id,move.id);
    assert.equal((await db.get(copy)).body,'fresh\n');
    assert.equal((await db.get(old)).body,exists.body);
    fs.renameSync(path('inside/1030.md'),path('renamed.md'));
    await assert.rejects(db.update(copy,{body:'no\n'}),{code:'conflict'});
    assert.equal(fs.readFileSync(path('copy.md'),'utf8'),'fresh\n');
    assert.equal(fs.readFileSync(path('renamed.md'),'utf8'),'title 1030\n');
    assert.equal((await db.get(copy)).body,'fresh\n');
  });
}
