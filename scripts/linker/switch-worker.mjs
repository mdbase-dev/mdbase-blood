// One independent Worker for each database open. All runtime and SQLite
// assets arrive from the harness. The SQL host binds the supplied wasm bytes
// to their digest before opening the SDK's own OPFS pool.
import initSqlite from '@sqlite.org/sqlite-wasm';
import {createAppCollectionSql} from './src/app-storage/collection-sql.ts';
import {appPoolNames} from './src/app-storage/app-sqlite-index.ts';
import {checkRename,monitorSqlite} from './blood-commit.mjs';
import {makeFixture,backend,turn} from './blood-switch.mjs';
self.onmessage=async({data})=>{
  try{
    const state=data.state??makeFixture(data.first);
    const {account,installation}=data;
    const scope={account,installation,collection:state.collection};
    const engine=data.commit?data.engine:backend(state);
    if(engine!==data.engine) throw new Error('unexpected engine');
    const {directory}=appPoolNames(scope);
    const root=await navigator.storage.getDirectory();
    let probe;
    const sql=await createAppCollectionSql({
      wasmSha256:data.sqliteDigest,
      maxWasmBytes:data.sqlite.length,
      loadWasm:async()=>data.sqlite,
      initialize:async options=>{
        const sqlite=await initSqlite(options);
        if(data.commit)probe=monitorSqlite(sqlite,data.index);
        return sqlite;
      }
    })({scope,signal:new AbortController().signal});
    const complete=result=>self.postMessage({state,result,directory});
    let result;
    try{
      // Require real sync access handles. No in-memory fallback qualifies.
      const temp=await root.getDirectoryHandle(directory);
      async function count(dir){
        let n=0;
        for await(const handle of dir.values()){
          n+=handle.kind==='file'?1:await count(handle);
        }
        return n;
      }
      const files=await count(temp);
      if(files===0) throw new Error('missing OPFS files');
      const interrupt=data.cut?async ready=>{
        complete({...ready,files});
        // The parent terminates this Worker after confirmation. The runtime
        // and SQLite do not get an opportunity to mark a clean shutdown.
        await new Promise(()=>{});
      }:null;
      const work=data.commit?
        await checkRename(state,data.runtime,sql,engine,probe,complete):
        await turn(state,data.runtime,sql,true,interrupt);
      result={...work,files};
    }finally{
      await sql.close();
    }
    complete(result);
  }catch(error){
    self.postMessage({error:String(error),detail:error.reason,stack:error.stack});
  }
};
