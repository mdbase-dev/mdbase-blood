import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {openHistoryStore} from '../lib/store.mjs';
import {snapshot,path,query} from './bench-data.mjs';

const {values}=parseArgs({options:{size:{type:'string',default:'10000'},rounds:{type:'string',default:'32'},dev:{type:'boolean'}}});
const size=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isInteger(rounds)&&rounds>=2);
assert.ok(Number.isInteger(size)&&size>=rounds);
const executable=values.dev?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const now=()=>performance.now();
const round=n=>Number(n.toFixed(2));
const median=values=>round(values.toSorted((a,b)=>a-b)[Math.floor(values.length/2)]);
const written=()=>process.platform==='linux'?Number(readFileSync('/proc/self/io','utf8').match(/wchar: (\d+)/)[1]):0;

async function measure(backend,file){
  const seed={files:snapshot(size,true)};
  const options={backend,wasm,executable};
  const create=now();
  let h=await openHistoryStore(file,{...options,initial:seed});
  try{
    const opened=now();
    await h.query(query);
    const built=now();
    const before=statSync(file).size;
    const durations=[],retries=[],io=written();
    const values=[];
    for(let j=0;j<rounds;j++){
      const key='key'+j;
      const op={op:'update',id:path(j),patch:{status:'done',title:'Edited '+j}};
      const opts={key,ifVersion:j,clock_ms:1767225600000+j};
      const t=now();
      const saved=await h.submit(op,opts);
      const sent=now();
      const again=await h.submit(op,opts);
      retries.push(now()-sent);
      durations.push(sent-t);
      assert.equal(saved.replayed,false);
      assert.equal(again.replayed,true);
      assert.deepEqual(saved.entries,again.entries);
      values.push(saved.version);
    }
    const w=written()-io;
    const addedBytes=statSync(file).size-before;
    assert.deepEqual(values,Array.from({length:rounds},(_,j)=>j+1));
    const start=now();
    assert.equal(await h.saveCheckpoint(),rounds);
    const savedMs=round(now()-start);
    await h.submit({op:'update',id:path(0),patch:{status:'open'}},{key:'after-checkpoint',clock_ms:1767226600000});
    await h.close();
    const fresh=now();
    h=await openHistoryStore(file,{...options,backend:backend==='wasm'?'native':'wasm'});
    const reopenMs=round(now()-fresh);
    assert.equal(h.version,rounds+1);
    const latest=await h.read(path(0));
    assert.equal(latest.frontmatter.status,'open');
    assert.equal(latest.frontmatter.title,'Edited 0');
    for(let i=1;i<rounds;i++)assert.equal((await h.read(path(i))).frontmatter.title,'Edited '+i);
    const audit=now();
    assert.deepEqual(await h.verify(),{version:rounds+1,commits:rounds+1,checkpoint:rounds});
    console.log(JSON.stringify({backend,size,rounds,seedBytes:before,addedBytes,
      meanWriteChars:w?round(w/rounds):undefined,createMs:round(opened-create),firstQueryMs:round(built-opened),
      medianCommitMs:median(durations),medianRetryMs:median(retries),savedMs,reopenMs,auditMs:round(now()-audit)}));
  }finally{await h.close();}
}

const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','bench-store-'));
try{
  for(const backend of ['native','wasm'])await measure(backend,join(dir,backend+'.sqlite'));
}finally{rmSync(dir,{recursive:true,force:true});}
