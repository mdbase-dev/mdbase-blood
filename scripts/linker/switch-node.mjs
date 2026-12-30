// Emscripten's in-memory VFS retains a named file through multiple sqlite3
// close/open cycles. This test needs no browser, account or persistent keys.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import initSqlite from '@sqlite.org/sqlite-wasm';
import {AppBinaryIndexHost,AppSqliteIndex,appSqlHost} from './src/app-storage/app-sqlite-index.ts';
import {SqliteIndex} from './src/app-storage/sqlite-index.ts';
import {backend,makeFixture,turn} from './blood-switch.mjs';

const [build]=process.argv.slice(2);
const sqlite=await initSqlite({print:()=>{},printErr:()=>{}});
const read=tag=>readFileSync(join(build,'connect-app-runtime'+tag+'.wasm'));
const reference=read('-reference'),blood=read('-measured'),sealed=read('');
function open(name) {
  const db=new sqlite.oo1.DB(name,'c');
  const index=new AppSqliteIndex(SqliteIndex.open(sqlite,db,{pragmas:false}));
  const host=new AppBinaryIndexHost(index);
  const sql={
    import:x=>appSqlHost(host,x),fence:()=>host.fence(),
    get needsRecovery(){return host.needsRecovery;}
  };
  return {
    opened:index.info.opened.toLowerCase(),sqliteVersion:index.info.sqliteVersion,sql,
    close:()=>index.close()
  };
}

for(const measured of [true,false]){
  for(const first of ['reference','blood']){
    const state=makeFixture(first);
    const name='/'+state.collection+'.sqlite';
    const log=[];
    for(let i=0;i<6;i++){
      const storage=open(name);
      try{
        const bytes=backend(state)==='reference'?reference:measured?blood:sealed;
        log.push(await turn(state,bytes,storage,measured));
      }finally{
        storage.close();
      }
    }
    // A seventh, independent sqlite3 handle checks the physical file as well.
    const db=new sqlite.oo1.DB(name,'r');
    try{
      assert.equal(db.selectValue('PRAGMA quick_check'),'ok');
      assert.equal(db.selectValue("SELECT count(*) FROM sqlite_schema WHERE type='table'")>1,true);
    }finally{db.close();}
    const expected=first==='blood'?3:2;
    assert.equal(log.filter(t=>t.phase<5&&t.requests).length,measured?expected:0);
    console.log('SQLite switch',first,measured?'measured':'sealed',JSON.stringify(log));
  }
}
