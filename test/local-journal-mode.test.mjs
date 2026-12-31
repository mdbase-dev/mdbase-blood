import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {Collection} from 'mdbase-blood/local';
import {LocalState} from '../lib/local-state.mjs';

function fixture(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','journal-mode-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'.mdbase');
  return {root,dir,path:join(dir,'blood','blood-v1.sqlite')};
}
function inspect(path,mode){
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,mode);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
}

const backends=process.env.MDBASE_TEST_STANDALONE?['standalone']:['native','wasm'];
for(const backend of backends){
  test(backend+' keeps the state journal across opens and checks every file in both modes',async t=>{
    const {root,path}=fixture(t);
    for(const stateJournal of [false,null,'WAL','off','memory','delete;']){
      await assert.rejects(()=>Collection.init(root,{timezone:'UTC'},{backend,stateJournal}),{code:'invalid_input'});
      assert(!existsSync(path));
    }
    const init=await Collection.init(root,{timezone:'UTC'},{backend});
    let row;
    try{
      row=await init.create({path:'a.md',body:'first\n'});
      await init.create({path:'b.md',body:'other\n'});
    }finally{await init.close();}
    inspect(path,'delete');
    for(const [stateJournal,mode] of [['wal','wal'],[undefined,'wal'],['delete','delete'],[undefined,'delete']]){
      const db=await Collection.open(root,{backend,stateJournal});
      try{
        const old=await db.get(row);
        assert.equal(old.id,row.id);
        assert.equal(old.revision,row.revision);
        row=await db.update(old,{body:old.body+'ok\n',ifRevision:old.revision});
        const other=join(root,'b.md');
        writeFileSync(other,readFileSync(other,'utf8')+'changed\n');
        await assert.rejects(()=>db.update(row,{body:'unexpected\n'}),{code:'conflict'});
        assert.equal(readFileSync(join(root,'a.md'),'utf8'),row.body);
        assert.equal((await db.status()).holds,0);
      }finally{await db.close();}
      inspect(path,mode);
    }
  });
}

test('opening a state file keeps SQLite’s writer lock until commit',{skip:process.platform!=='linux'},t=>{
  const host=fixture(t);
  mkdirSync(host.dir);
  new LocalState(host).close();
  const exec=DatabaseSync.prototype.exec;
  let checked=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    if(sql==='COMMIT'){
      // No host.lock in this direct probe. Observe SQLite's actual lock from
      // another process before allowing the initialization transaction to commit.
      const command=[
        "const db=new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
        "try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK')}catch(e){",
        "if(e.errcode===5)process.exit(0);throw e;}",
        "process.exit(1);"
      ].join('');
      const other=spawnSync(process.execPath,['--no-warnings','-e',command,host.path],
        {encoding:'utf8',timeout:10000});
      assert.equal(other.status,0,other.stderr||'A second connection acquired the writer lock');
      checked++;
    }
    return exec.call(this,sql);
  });
  new LocalState(host).close();
  assert.equal(checked,1);
});
