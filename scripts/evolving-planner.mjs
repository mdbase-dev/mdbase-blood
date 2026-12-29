// An open, changing history must produce exactly the one-step decisions of
// a full rebuild. Cross-check every resulting cut with Connect, including
// the contents of a warm query over unique titles, links and identity fields.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openHistory,wasmHistories,wasmEngine} from '../lib/node.mjs';
import {rustBatch,comparable} from './rust-collection.mjs';
import {path,snapshot} from './bench-data.mjs';

const executable=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const cold=await wasmEngine(module), memory=await wasmHistories(module);
const compact=value=>value.valid?value:{valid:false,index:value.index,
  error:{code:value.error.code,reason:value.error.details?.reason??null}};
const n=10;
const select=['file.path','title','status','uid','priority',{expr:'file.backlinks',name:'incoming'}];
const query={op:'query',select,order_by:[{field:'priority'},{field:'title'}]};
const identities=Object.fromEntries(Array.from({length:n},(_,i)=>['t'+i,path(i)]));
const title=i=>'Task '+String(i).padStart(6,'0');
const makeSeed=()=>{
  const files=snapshot(n,false);
  files['mdbase.yaml']='spec_version: "0.3.0"\nsettings: {id_field: uid, timezone: UTC}\n';
  files['_types/task.md']=files['_types/task.md'].replace('  unique:\n','  unique:\n    - {field: uid, enforce: report}\n');
  for(let i=0;i<n;i++){
    const key=path(i);
    files[key]=files[key].replace('type: task','type: task\nuid: key'+i)+'See [[key'+(i+1)%n+']] and [['+path((i+2)%n).slice(0,-3)+']].\n';
  }
  return {files,ids:identities};
};
function change(state,j,branch){
  const k=j%16;
  const i=(branch*3+Math.floor(j/16)+([2,3,4,5,9,11,13].includes(k)?0:1))%n;
  const id='t'+i, file=state.ids[id], doc=state.files[file];
  const next=(i+1)%n, name=branch+'-'+j;
  let op={op:'update',id};
  switch(k){
    case 0:op.patch={status:'done'};break;
    case 1:op.patch={title:title(next)};break;
    case 2:op.patch={priority:(branch+j)%5+1,title:'Fresh '+name};break;
    case 3:op.patch={uid:'key'+next};break;
    case 4:op.patch={uid:'new'+name};break;
    case 5:op.patch={priority:10};break;
    case 6:op.body='[[new'+branch+'-'+(j-2)+']] changed\n';break;
    case 7:op.patch={status:'open'};op.base=[{key:'status',observed:'stale'}];break;
    case 8:op.patch={title:'Fresh '+branch+'-'+(j-6)};break;
    case 9:op={op:'rename',id,from:file,to:'Notes/'+name+'.md',update_refs:branch%2===0};break;
    case 10:op.add={tags:['extra',name]};break;
    case 11:op={id,base:{path:file,document:doc},new:{path:file,document:doc+'[[key'+next+']]\n'}};break;
    case 12:op.patch={status:'bad'};break;
    case 13:op.unset=['uid'];break;
    case 14:op.patch={priority:2};op.if_revision='sha256:'+'1'.repeat(64);break;
    case 15:op.patch={title:'Cycle '+name};break;
  }
  const stage=[7,12].includes(k)?['head','submit','resurrect'][branch%3]:'submit';
  return {source:'api',stage,clock_ms:1767225600000+j,details:true,ops:[op]};
}
const counts={steps:0,refused:0,links:0,rewrites:0,issues:0,queries:0,rows:0};
for(let branch=0;branch<16;branch++){
  const seed=makeSeed();
  let state=seed;
  const steps=[];
  for(let j=0;j<64;j++){
    const mutation=change(state,j,branch);
    const request={op:'record_history',state,mutations:[mutation]};
    const one=cold(request);
    if(one.valid)state=one.state;
    steps.push({mutation,request,one,after:state,inspect:{op:'collection',files:state.files,operations:[query]}});
  }
  const decisions=rustBatch(steps.map(({request})=>({operations:[request]})));
  const views=rustBatch(steps.map(({inspect})=>inspect));
  const native=await openHistory(seed,{backend:'native',executable});
  const wasm=await memory(seed);
  try{
    let version=0;
    for(const [j,step] of steps.entries()){
      const {mutation,one,after}=step;
      const label=branch+'/'+j;
      assert.deepEqual(compact(one),decisions[j].results[0],'planner vs Rust '+label);
      const {ops,...options}=mutation;
      const expected=views[j].results[0];
      assert.equal(expected.valid,true);
      for(const h of [native,wasm]){
        assert.equal(h.version,version);
        const inspect=async act=>{
          if(one.valid)assert.deepEqual(await act(),one.entries[0],label);
          else await assert.rejects(act(),e=>{
            const {version:rejectedAt,...reason}=e.cause;
            assert.equal(rejectedAt,version);
            assert.deepEqual(reason,one,label);
            return true;
          });
        };
        await inspect(()=>h.preview(ops,{...options,ifVersion:version}));
        assert.equal(h.version,version);
        await inspect(()=>h.append(ops,{...options,ifVersion:version}));
        assert.deepEqual(await h.checkpoint(),after,'checkpoint '+label);
        const actual=await h.query(query);
        assert.deepEqual(comparable(actual,'query'),comparable(expected,'query'),'warm query '+label);
      }
      counts.steps++;
      counts.queries++;
      counts.rows+=expected.results.length;
      if(!one.valid){counts.refused++;continue;}
      version++;
      const detail=one.entries[0].details;
      counts.links+=detail.broken_links.length;
      counts.rewrites+=detail.link_rewrites.length;
      counts.issues+=detail.issues.length;
    }
  }finally{await native.close();await wasm.close();}
}
console.log('Ordered edits and warm queries vs Rust',JSON.stringify(counts));
