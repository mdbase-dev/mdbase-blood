// Each version gets a cold Rust and Blood query and two warm sessions.
// Run one query per command to exercise reuse, edits and invalidation.
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {openNativeSession,wasmSessions,wasmEngine,stringify} from '../lib/node.mjs';
import {comparable,rustBatch} from './rust-collection.mjs';

const file = process.argv.includes('--dev')?'build/dev':'build/mdbase';
const module = await WebAssembly.compile(readFileSync(file+'.wasm'));
const openWasm = await wasmSessions(module);
const cold = await wasmEngine(module);
const config = 'spec_version: "0.3.0"\nsettings:\n  id_field: uid\n';
let seed=0x4589854c;
function pick(items) {
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return items[Math.floor(seed*items.length/2**32)];
}
const select=(...list)=>list.map((expr,i)=>({expr,name:'test'+i}));
const query=options=>({op:'query',...options});
const operations=[
  {op:'evaluate_cel',path:'Start.md',expression:'file.backlinks'},
  {op:'evaluate_cel',path:'A/T.md',expression:'file.hasLink("[[shared]]")'},
  query({select:select('file.backlinks','file.links','file.embeds')}),
  query({where:'file.backlinks.size() > 0',select:select('file.backlinks.size()','file.asLink()'),limit:6,
    order_by:[{field:'test0',direction:'desc'}]}),
  query({projections:{incoming:'file.backlinks'},where:'projection.incoming.exists(x, x == "[[/Start]]")',
    select:['file.path','projection.incoming']}),
  query({select:select('file.hasLink("[[shared]]")','file.hasLink("[[Start]]")','file.hasLink("[[A/T]]")')}),
  query({select:select('link("[[shared]]").asFile() == null','link("[[Start]]").asFile().file.name',
    'link("[[T]]").asFile().file.path')}),
  query({where:'file.hasLink("[[T]]") || file.backlinks.size() > 1',
    select:select('file.embeds.size()','file.links.size()','file.backlinks'),offset:1,limit:8})
];
const names=['Start','A/T','B/T','A/One','A/Two','B/One','B/Three','C/z','C/É','D/check','Empty','C/space here'];
const pool=[...names,'Start','T','One','shared','shared','missing','/Start','./T','C/é'];
function source(id) {
  const target=()=>pick(pool);
  const to=target();
  const body=['[[shared]]','![['+target()+']]','[['+to+']] [[ '+to+' ]]',
    '[[T|label]]','[[Start#section]]','\x60[[not a link]]\x60',
    '[start](/Start.md)','[other](../B/T.md)','[[C/space here]]',''];
  return '---\nuid: '+id+'\nrefs: ["[['+target()+']]", "[['+target()+']]"]\n---\n'+
    [pick(body),pick(body),pick(body)].join('\n')+'\n';
}
function generate() {
  let files={'mdbase.yaml':config};
  const ids=names.map((_,i)=>i===0?'shared':'n'+i);
  names.forEach((name,i)=>files[name+'.md']=source(ids[i]));
  const cuts=[];
  for(let step=0;step<16;step++) {
    const changes={};
    if(step===3 || step===5 || step===10) {
      const i=step===10?0:1;
      ids[i]=step===3?'shared':'n'+i;
      changes[names[i]+'.md']=source(ids[i]);
    } else if(step===6 || step===11) {
      changes['Extra.md']=step===6?source('extra'):null;
    } else if(step===14) {
      changes['mdbase.yaml']='spec_version: "0.3.0"\n';
    } else if(step) {
      for(let k=0;k<1+(step%3);k++) {
        const i=pick([...names.keys()]);
        changes[names[i]+'.md']=source(ids[i]);
      }
    }
    files={...files,...changes};
    for(const path in changes) if(changes[path]===null) delete files[path];
    cuts.push({request:{op:'collection',files,operations},changes});
  }
  return cuts;
}

let queries=0,rows=0,expressions=0,mismatched=0;
const errors=[];
for(let i=0;i<16;i++){
  const cuts=generate();
  const rust=rustBatch(cuts.map(({request})=>request));
  const native=await openNativeSession(cuts[0].request.files,{executable:file});
  const wasm=await openWasm(cuts[0].request.files);
  try {
    for(const [j,cut] of cuts.entries()){
      if(j){
        assert.ok((await native.sync(cut.changes)).valid);
        assert.ok((await wasm.sync(cut.changes)).valid);
      }
      const baseline=cold(cut.request);
      for(const [k,op] of operations.entries()){
        const got=await native.execute(op);
        assert.deepEqual(await wasm.execute(op),got,'Native and WASM diverged at '+[i,j,k]);
        assert.deepEqual(got,baseline.results[k],'Incremental and fresh diverged at '+[i,j,k]);
        const want=rust[j].results[k];
        assert.equal(want.valid,true,JSON.stringify(want).slice(0,180));
        if (op.op==='query') {queries++; rows+=want.results.length;} else expressions++;
        if(!isDeepStrictEqual(comparable(want,op.op),comparable(got,op.op))){
          mismatched++;
          if(errors.length<100) errors.push({i,j,k,files:cut.request.files,op,want,got});
        }
      }
    }
  } finally {await native.close(); await wasm.close();}
}
console.log('Backlink queries',queries,'rows',rows,'expressions',expressions,'mismatches',mismatched);
if(mismatched){
  writeFileSync('build/backlink-diffs.json',stringify(errors,2));
  process.exitCode=1;
}
