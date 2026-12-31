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
  test(backend+' rechecks same-name replacements and uses the complete folder after a cold lookup',async t=>{
    const {path,root}=fixture(t,513);
    for(let i=0;i<513;i++){
      fs.writeFileSync(path('inside/'+i+'.md'),'---\ncode: key-'+i+'\n---\nbody '+i+'\n');
    }
    let db=await Collection.open(root,{backend});
    t.after(async()=>{await db?.close();});
    const old=await db.get('inside/37.md');
    const other=await db.get('inside/4.md');
    const moved=await db.rename(other,'moved.md');
    await db.close();db=undefined;
    fs.writeFileSync(path('new'),'---\ncode: "\\x6bey-39"\n---\nchanged\n');
    fs.renameSync(path('new'),path(old.path));
    fs.writeFileSync(path('inside/37-other.txt'),'not a record');
    db=await Collection.open(root,{backend});
    const lookup={where:'code == "key-39"',order_by:[{field:'file.path',direction:'asc'}],limit:10};
    const result=await db.query(lookup);
    assert.deepEqual(result.records.map(r=>r.path),[old.path,'inside/39.md']);
    const fresh=await db.get(old);
    assert.equal(fresh.id,old.id);
    assert.equal(fresh.body,'changed\n');
    assert.notEqual(fresh.revision,old.revision);
    assert.equal(result.records[0].revision,fresh.revision);
    assert.equal((await db.get(other.path)).id,moved.id);
    assert.equal((await db.query({where:'code == "key-37"'})).records.length,0);
    assert.equal((await db.query({limit:10,offset:512})).records.length,1);
    assert.deepEqual((await db.query(lookup)).records,result.records);
    await db.update(fresh,{set:{code:'outside-edited'}});
    assert.equal((await db.query(lookup)).records.length,1);
    assert.equal((await db.get(other)).path,'moved.md');
    await db.close();db=undefined;
    db=await Collection.open(root,{backend});
    assert.equal((await db.get(old)).frontmatter.code,'outside-edited');
    assert.equal((await db.get(other.path)).id,other.id);
  });
  test(backend+' restores the previous view on catalog failure and admits same-path edits only after repair',async t=>{
    const {path,root}=fixture(t);
    const config=path('mdbase.yaml'),valid=fs.readFileSync(config);
    let db=await Collection.open(root,{backend});
    t.after(async()=>{await db?.close();});
    const previous=await db.get('inside/31.md');
    const old=await db.get('inside/151.md');
    const moved=await db.rename(old,'current.md');
    await db.close();db=undefined;
    fs.writeFileSync(config,Buffer.of(255,254));
    fs.writeFileSync(path('temporary'),'---\ncode: fresh\n---\n[[current]]\n');
    fs.renameSync(path('temporary'),path(previous.path));
    db=await Collection.open(root,{backend});
    assert.equal((await db.scanReport()).accepted,false);
    assert.equal((await db.get(previous)).revision,previous.revision);
    assert.equal((await db.get(old.path)).id,moved.id);
    assert.equal((await db.query({where:'code == "fresh"'})).records.length,0);
    const {cursor}=await db.changes();
    fs.writeFileSync(config,valid);
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    const observed=await db.get(previous);
    assert.equal(observed.id,previous.id);
    assert.notEqual(observed.revision,previous.revision);
    assert.deepEqual((await db.changes(cursor)).changes,[{kind:'put',path:previous.path,id:previous.id}]);
    assert.deepEqual((await db.query({where:'code == "fresh"'})).records.map(r=>r.id),[previous.id]);
    assert.deepEqual((await db.links(moved)).backlinks,[previous.id]);
    await assert.rejects(db.update(observed,{ifRevision:previous.revision,body:'stale'}),{code:'conflict'});
    await db.close();db=undefined;
    db=await Collection.open(root,{backend});
    assert.deepEqual(await db.get(previous),observed);
    assert.equal((await db.get(old.path)).id,moved.id);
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

for(const backend of process.env.MDBASE_TEST_STANDALONE?['standalone']:['native','wasm']){
  for(const kind of ['edited','added','removed','renamed','directory','boundary','config','target','batch']){
    test(backend+' event checks protect against an outside change to '+kind,async t=>{
      const {path,root}=fixture(t);
      fs.mkdirSync(path('empty'));
      const a='inside/0.md',b='inside/1.md',elsewhere='inside/23.md';
      const db=await Collection.open(root,{backend,writeCheck:'events'});
      t.after(()=>db.close());
      let row=await db.get(a);
      for(let i=0;i<3;i++)row=await db.update(row,{body:'saved '+i+'\n'});
      const original=fs.readFileSync(path(a),'utf8');
      switch(kind){
        case 'edited':{
          const old=fs.statSync(path(elsewhere));
          fs.writeFileSync(path(elsewhere),'other 23\n');
          fs.utimesSync(path(elsewhere),old.atime,old.mtime);
          break;
        }
        case 'added':fs.writeFileSync(path('empty/é.md'),'new');break;
        case 'removed':fs.unlinkSync(path(elsewhere));break;
        case 'renamed':fs.renameSync(path(elsewhere),path('empty/moved.md'));break;
        case 'directory':
          fs.mkdirSync(path('.import'));
          fs.writeFileSync(path('.import/late.md'),'late');
          fs.renameSync(path('.import'),path('import'));
          break;
        case 'boundary':fs.writeFileSync(path('inside/mdbase.yaml'),'spec_version: "0.3.0"\n');break;
        case 'config':fs.appendFileSync(path('mdbase.yaml'),'\n# local settings\n');break;
        case 'target':fs.writeFileSync(path(a),'outside');break;
        case 'batch':fs.writeFileSync(path(b),'outside');break;
      }
      const before=fs.readFileSync(path(b),'utf8');
      const change=kind==='batch'?db.batch([{op:'update',target:row,body:'rejected'},
        {op:'replace',target:b,document:'also rejected'}]):db.update(row,{body:'rejected'});
      if(kind==='target'){
        // A single disputed draft is recoverable. Its edit is held in the
        // database while the non-cooperating writer keeps the disk file.
        await change;
        assert.equal((await db.holds()).length,1);
        assert.equal((await db.get(row)).body,'rejected');
      }else{
        await assert.rejects(change,{code:'conflict'});
        assert.deepEqual(await db.holds(),[]);
      }
      assert.equal(fs.readFileSync(path(a),'utf8'),kind==='target'?'outside':original);
      assert.equal(fs.readFileSync(path(b),'utf8'),before);
      assert.equal(fs.existsSync(path('.mdbase-blood-txn')),false);
      if(kind==='edited'){
        assert.equal(fs.readFileSync(path(elsewhere),'utf8'),'other 23\n');
        assert.equal((await db.get(elsewhere)).body,'other 23\n');
        await db.update(a,{body:'after conflict\n'});
        assert.equal(fs.readFileSync(path(a),'utf8'),'after conflict\n');
      }
    });
  }
  test(backend+' event policy handles structural writes, aliases and reopen',async t=>{
    const {path,root}=fixture(t);
    const options={backend,writeCheck:'events'};
    const db=await Collection.open(root,options);
    let row;
    try{
      row=await db.create({path:'Added/first.md',body:'created\n'});
      await db.rename(row,'Added/second.md');
      await db.update(row,{body:'saved\n'});
      await db.update(row,{body:'last\n'});
      fs.writeFileSync(path('Added/other.md'),'external');
      await assert.rejects(db.delete(row),{code:'conflict'});
    }finally{await db.close();}
    const reopened=await Collection.open(root,options);
    t.after(()=>reopened.close());
    const note=await reopened.get('Added/second.md');
    assert.equal(note.id,row.id);
    assert.equal(note.body,'last\n');
    assert.equal((await reopened.get('Added/other.md')).body,'external');
  });
}
