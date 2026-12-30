// Is the host's large-folder reserve still useful with this allocator?
// Use one fresh process per arm to isolate V8's module and memory caches.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {loadavg} from 'node:os';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {query,snapshot} from './bench-data.mjs';
import {instantiate} from '../lib/wasm.mjs';
import {sessionFactory,startSession,wasmTransport} from '../lib/session.mjs';

const {values:v,positionals:paths}=parseArgs({allowPositionals:true,options:{
  size:{type:'string',default:'10000'},cycles:{type:'string',default:'3'},
  rounds:{type:'string',default:'2'},mode:{type:'string'},
}});
const size=Number(v.size),cycles=Number(v.cycles),rounds=Number(v.rounds);
assert(paths.length&&Number.isInteger(size)&&size>=100&&size<=50000);
assert(Number.isInteger(cycles)&&cycles>=1&&cycles<=20);
assert(Number.isInteger(rounds)&&rounds>=1&&rounds<=20);
if(v.mode) {
  assert(paths.length===1&&['reserve','direct'].includes(v.mode));
  const files=snapshot(size,false),bytes=readFileSync(paths[0]);
  const runtime=await instantiate(bytes);
  const open=v.mode==='reserve'?sessionFactory(runtime):f=>startSession(wasmTransport(runtime),f,{});
  const pages=()=>runtime.e.memory.buffer.byteLength/65536;
  const initialPages=pages(),samples=[];
  let proof;
  for(let cycle=1;cycle<=cycles;cycle++){
    const load=loadavg()[0],started=performance.now();
    const db=await open(files);
    const opened=performance.now(),afterOpen=pages();
    try{
      const result=await db.query(query);
      const answered=performance.now();
      assert.equal(result.paths.length,query.limit);
      const fingerprint=createHash('sha256').update(JSON.stringify(result)).digest('hex');
      proof??=fingerprint;
      assert.equal(fingerprint,proof);
      samples.push({cycle,load,afterOpen,afterQuery:pages(),
        open:+(opened-started).toFixed(3),throughQuery:+(answered-started).toFixed(3)});
    }finally{await db.close();}
  }
  console.log(JSON.stringify({path:paths[0],mode:v.mode,size,initialPages,samples,proof}));
}else{
  const arms=paths.flatMap(p=>['reserve','direct'].map(mode=>[p,mode]));
  let proof;
  for(let i=0;i<rounds;i++)for(const [p,mode] of (i%2?arms.toReversed():arms)){
    const run=spawnSync(process.execPath,['--no-warnings',fileURLToPath(import.meta.url),'--mode',mode,
      '--cycles',v.cycles,'--size',v.size,p],{encoding:'utf8'});
    if(run.error)throw run.error;
    assert.equal(run.status,0,[p,mode,run.signal,run.stderr].join('\n'));
    const row=JSON.parse(run.stdout);
    proof??=row.proof;
    assert.equal(row.proof,proof,'query mismatch');
    console.log(JSON.stringify({round:i+1,...row}));
  }
}
