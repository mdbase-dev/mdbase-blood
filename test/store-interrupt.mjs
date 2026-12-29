import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {openHistoryStore} from '../lib/store.mjs';
import {RecordHistory,wasmEngine} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const engine=await wasmEngine(wasm);
const example=JSON.parse(readFileSync('examples/planner.json','utf8'));
const initial=example.state;
const history=new RecordHistory(engine,initial);
const start=history.checkpoint(),entries=history.extend(example.mutations);
const final=history.checkpoint();
const script=fileURLToPath(new URL('./store-crash.mjs',import.meta.url));
const phases={
  create:['locked','seed','created','before-commit','committed'],
  edit:['locked','receipt','conflict','head','before-commit','committed'],
  dismiss:['receipt','dismissed','head','before-commit','committed'],
  snapshot:['locked','snapshot','before-commit','committed']
};

for(const backend of ['native','wasm']){
  for(const [mode,points] of Object.entries(phases))test(backend+' SIGKILL during '+mode,async t=>{
    const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','interrupt-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    for(const point of points){
      const path=join(dir,point+'.sqlite');
      const load=()=>openHistoryStore(path,{backend:backend==='native'?'wasm':'native',initial,wasm,executable});
      if(mode!=='create'){
        const db=await load();
        try{
          await db.saveCheckpoint();
          if(mode!=='edit')await db.extend(example.mutations,{key:'plan',ifVersion:0});
        }finally{await db.close();}
      }
      const result=spawnSync(process.execPath,['--no-warnings',script,path,backend,mode,point],{encoding:'utf8',timeout:60000});
      assert.equal(result.signal,'SIGKILL',point+' '+(result.error||result.stderr));
      const db=await load();
      try{
        const committed=point==='committed';
        const edited=mode==='dismiss'||mode==='snapshot'||mode==='edit'&&committed;
        const dismissed=mode==='dismiss'&&committed;
        assert.equal(db.version,dismissed?5:edited?4:0);
        assert.deepEqual(await db.checkpoint(),edited?final:start);
        assert.equal((await db.conflicts()).length,Number(edited&&!dismissed));
        assert.equal((await db.verify()).checkpoint,mode==='create'?null:mode==='snapshot'&&committed?4:0);
        const retry=await db.extend(example.mutations,{key:'plan',ifVersion:0});
        assert.equal(retry.replayed,edited);
        assert.deepEqual(retry.entries,entries);
        const ack=await db.submit({op:'conflict_dismiss',id:'walk',mutation:'plan'},{key:'done',ifVersion:4});
        assert.equal(ack.replayed,dismissed);
        assert.equal(db.version,5);
        assert.equal((await db.verify()).commits,2);
        assert.deepEqual(await db.conflicts(),[]);
        assert.equal((await db.conflicts({includeDismissed:true}))[0].dismissedBy,'done');
      }finally{await db.close();}
    }
    t.diagnostic(points.length+' process interruptions checked across targets');
  });
}
