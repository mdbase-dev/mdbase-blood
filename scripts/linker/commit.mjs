// Pause the actual SQLite call stack in a test Worker. The parent kills
// that Worker, so there is no exception path, rollback or shutdown hook.
import {AppWasmRuntime} from './src/app-host/wasm-runtime.ts';
import {initializeAppCollectionConfig} from './src/app-host/collection-timezone.ts';
import {connect, inProcessConnector} from './src/thin-client.ts';

export function monitorSqlite(sqlite, cut) {
  const proto=sqlite.oo1.DB.prototype;
  const execute=proto.exec;
  const points=[];
  let report=null;
  function step(name){
    if(!report)return;
    points.push(name);
    if(cut!==points.length-1)return;
    if(!self.crossOriginIsolated)throw Error('requires isolated Worker');
    const wait=new Int32Array(new SharedArrayBuffer(4));
    report([...points]);
    Atomics.wait(wait,0,0,120000);
    throw Error('interruption failed');
  }
  proto.exec=function(sql,...rest){
    if(sql==='COMMIT')step('before');
    const result=execute.call(this,sql,...rest);
    if(sql==='COMMIT')step('after');
    return result;
  };
  if(proto.exec===execute)throw new Error('SQLite instrumentation unavailable');
  return {
    begin(notify){report=notify;},
    end(){report=null;return [...points];}
  };
}

const oldPath='Sites/River.md',newPath='Sites/Basin.md';
const content=[
  [oldPath,'Source — 水\n'],
  ['Index.md','See [[Sites/River|task list]] and [[Sites/River#Heading]].\n'],
  ['Sites/Plan.md','Open [the report](River.md) then return.\n'],
  ['Unrelated.md','A sentence about a river.\n']
];
export async function checkRename(state, bytes, storage, engine, probe, notify){
  const {collection,replicaId,deviceId}=state;
  const expected=state.recover?'unclean':'fresh';
  if(storage.opened!==expected)throw Error('expected '+expected+' saw '+storage.opened);
  const rt=await AppWasmRuntime.create(bytes,storage.sql);
  const x=rt.x;
  const count=()=>engine==='blood'?x.blood_requests():0;
  let db;
  try{
    rt.openUnsyncedConsuming({collection,replicaId,deviceId,opened:storage.opened,sqliteVersion:storage.sqliteVersion});
    if(!state.recover)await initializeAppCollectionConfig(rt,collection,'UTC',new AbortController().signal);
    db=await connect({app:{name:'commit-qualification',version:'1'},connector:inProcessConnector(rt,{collection}),reconnect:false});
    const read=id=>db.get(id,{include:{document:true}});
    async function snapshot(){
      const rows=[];
      for(const id of state.ids){
        const row=await read(id);
        if(row.id!==id)throw new Error('changed identity');
        rows.push([row.path,row.document,row.revision]);
      }
      const list=await db.query({});
      if(list.records.length!==rows.length) throw Error('unexpected number of results');
      if(JSON.stringify(list.records.map(r=>r.path).sort())!==JSON.stringify(rows.map(r=>r[0]).sort()))
        throw Error('catalog and documents disagree');
      return rows;
    }
    if(state.recover){
      const records=await snapshot();
      return {engine,opened:storage.opened,records};
    }
    state.ids=[];
    for(const [path,body] of content){
      const w=await db.create({path,body,frontmatter:{kind:'sample'}});
      await w.confirmed;
      state.ids.push(w.records[0].id);
    }
    state.before=await snapshot();
    const record=await read(state.ids[0]);
    const calls=count();
    state.recover=true;
    probe.begin(points=>notify({engine,points,blocked:true}));
    const renamed=await db.rename(record,newPath,{updateRefs:true,ifRevision:record.revision});
    await renamed.confirmed;
    const points=probe.end();
    const planned=count()-calls;
    if(!points.length||points.length%2)throw Error('missing SQLite boundaries');
    if(engine==='blood'&&(planned===0||count()!==x.blood_replies()))throw Error('rename missed Blood');
    const records=await snapshot();
    if(records[0][0]!==newPath||!records[1][1].includes('Basin')||!records[2][1].includes('Basin')||
      records[1][1].includes('Sites/River')||records[2][1].includes('River.md')||
      JSON.stringify(records[3])!==JSON.stringify(state.before[3]))throw Error('rename did not rewrite both link shapes');
    return {engine,opened:storage.opened,records,points,planned};
  }finally{
    db?.close();
    if(!await rt.close())throw Error('failed to close runtime');
  }
}
