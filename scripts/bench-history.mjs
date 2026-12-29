// End-to-end resident edits including transport, indexed uniqueness checks,
// lifecycle, rollback, validation, receipts and refresh of a sorted query.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openHistory,wasmHistories} from '../lib/node.mjs';
import {snapshot,path,query} from './bench-data.mjs';

const {values}=parseArgs({options:{dev:{type:'boolean'},size:{type:'string',default:'10000'},
  rounds:{type:'string',default:'16'},backend:{type:'string',default:'both'}}});
const size=Number(values.size),rounds=Number(values.rounds);
assert.ok(Number.isInteger(size)&&size>=10);
assert.ok(Number.isInteger(rounds)&&rounds>0);
assert.ok(['both','native','wasm'].includes(values.backend));
const executable=values.dev?'build/dev':'build/mdbase';
const files=snapshot(size,true);
const clean=x=>Number(x.toFixed(3));
const now=()=>performance.now();
const median=xs=>clean(xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)]);
async function run(backend,open){
  const began=now();
  const h=await open({files});
  const opened=now();
  const times={};
  const observe=(key,t)=>(times[key]??=[]).push(now()-t);
  const calendar=new Map();
  function expected(){
    const selected=[];
    for(let i=0;i<size;i++)if((calendar.get(i)??i%4!==0) && i%5<3)selected.push(i);
    selected.sort((a,b)=>a%5-b%5||a%28-b%28||a-b);
    return {count:selected.length,paths:selected.slice(0,25).map(path)};
  }
  function verify(reply){
    const {count,paths}=expected();
    assert.equal(reply.meta.total_count,count);
    assert.deepEqual(reply.paths,paths);
  }
  try{
    const first=await h.query(query);
    const built=now();
    verify(first);
    for(let j=0;j<rounds;j++){
      const i=5*((j*37)%Math.floor(size/5));
      const open=!(calendar.get(i)??i%4!==0);
      const id=path(i);
      const op={op:'update',id,patch:{status:open?'open':'done',title:'Edited '+j}};
      const options={clock_ms:1767225600000+j,ifVersion:j};
      const prior=await h.holder(id);
      let start=now();
      const preview=await h.preview(op,options);
      observe('preview',start);
      assert.deepEqual(await h.holder(id),prior);
      assert.equal(h.version,j);
      start=now();
      const receipt=await h.submit(op,options);
      observe('commit',start);
      assert.deepEqual(receipt,preview);
      assert.equal(receipt.effects.length,1);
      assert.equal(receipt.status,'applied');
      assert.equal(receipt.effects[0].path,id);
      assert.deepEqual(receipt.details.issues,[]);
      assert.equal(h.version,j+1);
      start=now();
      const note=await h.read(id);
      observe('read',start);
      assert.equal(note.frontmatter.title,op.patch.title);
      assert.equal(note.frontmatter.status,op.patch.status);
      assert.equal(note.frontmatter.modified,new Date(options.clock_ms).toISOString());
      const copy={...op,id:path(i+1),patch:{title:op.patch.title}};
      start=now();
      await assert.rejects(h.submit(copy,{...options,ifVersion:j+1}),e=>e.cause?.error?.details?.reason==='duplicate_value');
      observe('rejectedDuplicate',start);
      assert.equal(h.version,j+1);
      calendar.set(i,open);
      start=now();
      const result=await h.query(query);
      observe('page',start);
      verify(result);
    }
    const medians=Object.fromEntries(Object.entries(times).map(([k,v])=>[k,median(v)]));
    console.log(JSON.stringify({backend,size,rounds,openMs:clean(opened-began),firstQueryMs:clean(built-opened),medianMs:medians}));
  }finally{await h.close();}
}
if(values.backend!=='wasm')await run('native',state=>openHistory(state,{backend:'native',executable}));
if(values.backend!=='native')await run('wasm',await wasmHistories(readFileSync(executable+'.wasm')));
