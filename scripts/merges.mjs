// Compare all three sides of conflicts and exact output bytes. The ordinary
// conformance adapter discards losing values and missing-field markers.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const dialect='json-schema-2020-12';
const entry={type:'object',properties:{labels:{type:'array',uniqueItems:true},name:{type:'string'},stamp:{},rank:{}}};
const shared={$defs:{items:{uniqueItems:true},prop:{allOf:[{type:'array'},{$ref:'#/$defs/items'}]},
  row:{properties:{labels:{$ref:'#/$defs/prop'},source:{type:'string'}}}},
  row:{allOf:[{$ref:'#/$defs/row'},{properties:{stamp:{},nested:{uniqueItems:true}}}]}};
const spec={name:'Édition',kind:'mdbase.type',schema:{dialect,value:entry},match:{path_glob:'Books/**/*.md'},
  lifecycle:{on_update:{set:{stamp:{now:true}}}},collection:{merge:{rank:'max',count:'min'}}};
const merge=rules=>({collection:{merge:rules}});
const named=Object.fromEntries(['edition','other','third'].map((n,i)=>[n,{...spec,name:i?n:spec.name}]));
const variants={
  simple:[spec],untyped:[],always:[{...spec,match:{}}],never:[{...spec,match:undefined}],
  typed:[{...spec,match:{where:{admit:true}}}],
  same:[spec,named.other],disagree:[spec,{...named.other,...merge({rank:'min',labels:'conflict'})}],
  conflict:[spec,{...named.other,...merge({rank:'min'})},named.third],
  duplicate:[spec,{...spec,name:'édition'}],
  invalid:[{...spec,match:{expr:'now() != null'}}],
  referenced:[{...spec,schema:{dialect,ref:'schema.json#/row'}}],
  inline:[{...spec,schema:{dialect,value:{...shared,$ref:'#/row'}}}],
  composite:[{...spec,schema:{dialect,value:{allOf:[entry,{properties:{nested:{allOf:[{uniqueItems:true}]}}}]}}}],
  explicit:[{...spec,...merge({'/rank':'max','/my~1rank':'min','/count':'min','/a.b':'union','/labels':'conflict'})}],
  pointer:[{...spec,lifecycle:{on_update:[{set:{'/my~1rank':{now:true},'/stamp':{today:true},'deep.value':{now:true}}}]}}],
  where:[{...spec,match:{expr:'raw.admit == true'}}],
  timed:[{...spec,match:{expr:'date(timestamp("2026-02-22T23:30:00Z")) == "2026-02-23"'}}],
  ignored:[{...spec,lifecycle:{on_read:{set:{unknown:{now:true}}}},match:{}}],
  aNumbers:[{...spec,...merge({name:'max',rank:'min',stamp:'min','/my~1rank':'min'})}],
  union:[{...spec,...merge({name:'union',rank:'union',tags:'conflict',nested:'union'})}],
  overwrite:[{...spec,...merge({stamp:'min',tags:'min',labels:'max'})}],
  mixed:[{...spec,match:{fields_present:['admit']},...merge({name:'min',stamp:'min'})},named.other],
};
const block=o=>Object.entries(o).filter(([,v])=>v!==undefined).map(([k,v])=>k+': '+JSON.stringify(v)+'\n').join('');
const doc=(o,body='',eol='\n',comment='')=>('---\n'+comment+block(o)+'---\n'+body).replaceAll('\n',eol);
const stamps=['2025-02-10T00:30:00+03:00','2025-02-09T23:30:00Z','2025-02-09T23:30:00.0000000001Z',
  '2025-02-10t00:00:00-02:00','2025-02-10','2025-02-09','not a date','2025-02-10T00:00:00',
  '0000-02-29T12:34:00+02:30','0000-03-01T00:00:00Z','2025-02-10 00:00:00Z','1998-12-31T23:59:60Z'];
const declarations=[{}, {type:'édition'},{type:'ÉDITION'},{type:'Édition'},{type:'unknown'},{type:''},{type:false},
  {types:['Édition','other','third']},{types:['ÉDITION',false]},{type:'other'},{types:['Édition','Édition']},{kind:'édition'}];
const paths=['Books/Novel.md','Books/Classics/Novel.md','Drafts/Novel.md','Books/Novel.yaml'];
const bodies=['alpha\nbeta\ngamma\n','alpha\nB\ngamma\n','A\nbeta\ngamma\n','alpha\nbeta\nG\n','one line',''];
const arrays=[null,undefined,[],[1,2],[1,1,2],[2,3],[{a:1},false],[{a:1},'x'],['a','b'],'tag','x',42];
const numbers=[undefined,null,-1,1,2,3,1.25,1e12,'a',false,[],{test:true}];
let seed=0x16242323;
function pick(a){ seed=(Math.imul(seed,1664525)+1013904223)>>>0;return a[(seed>>>5)%a.length]; }
const rows=[];
for(const [label,defs] of Object.entries(variants)){
  const types=Object.fromEntries(defs.map((d,i)=>[i+'.md',doc(d)]));
  if(label==='referenced')types['schema.json']=JSON.stringify(shared);
  for(const custom of [true,false]){
    const config='spec_version: 0.3.0\nsettings: {timezone: Australia/Melbourne, explicit_type_keys: '+(custom?'[kind]':'[type, types]')+'}\n';
    const operations=[];
    for(let i=0;i<80;i++){
      const path=paths[i%paths.length],yaml=path.endsWith('.yaml');
      const declaration=declarations[i%declarations.length];
      const common={...declaration,admit:i%5!==1};
      const fields=side=>i<12?{...common,name:['T','A','Z'][side],labels:[['a'],['b'],['c']][side],tags:[['a','b'],['a','x'],['b','y']][side],
        rank:[2,1,3][side],count:[1,2,0][side],nested:[[1],[1,2],[1,3]][side],stamp:stamps[side],
        'my/rank':[0,9,3][side],'a.b':[[1],[2],[3]][side]}:
        {...common,name:pick(['Alice','Zoë',undefined,null,pick(stamps)]),tags:pick(arrays),labels:pick(arrays),rank:pick(numbers),count:pick(numbers),
        stamp:pick(stamps),nested:pick(arrays),'my/rank':pick(numbers),'a.b':pick(arrays)};
      const source=side=>{
        const obj=fields(side);
        if(i<12)return yaml?block(obj):doc(obj,bodies[0]);
        const eol=pick(['\n','\r\n','\n']);
        const comment=pick(['','# edition\n','# note\n\n']);
        const bom=i%17===0&&side===1?'\uFEFF':'';
        return bom+(yaml?(comment+block(obj)).replaceAll('\n',eol):doc(obj,pick(bodies),eol,comment));
      };
      const base=source(0),first=source(1),second=source(2);
      operations.push({op:'merge_strategies',path,document:first,...i%5===4?{fields:['rank','tags','title','stamp','name','foo']}:{}});
      const renamed=i%7===0?{base:'a.md',first:path,second:'New/Title.md'}:undefined;
      operations.push({op:'merge_records',path,paths:renamed,base,first,second});
    }
    rows.push({op:'collection',label:label+' '+(custom?'custom':'ordinary'),config,types,operations});
  }
}
const special=['','one line','---\nbad: [\n---\nfirst','---\nbad: [\n---\nsecond','---\n- sequence\n---\none','---\nfield: a\n---\n# title\n',
  '---\n# empty\n---\n','---\nstatus: null\n---\none','---\nstatus: 1\n# trailing\n---\nbody\n','---\r\nfield: a\r\n---\r\n# title\r\n'];
for(const base of special){
  const operations=special.flatMap(first=>special.map(second=>({op:'merge_records',path:'Note.md',base,first,second})));
  rows.push({op:'collection',label:'invalid and raw',operations});
}

// Guard field order and wholesale entry copying when an incoming value
// already has a user-selected scalar style, comments or a multi-line tail.
const multi=[
  'rank: 1\nlabels:\n  - a\n  - b\n',
  'rank: 2 # local\nlabels: [a, c] # keep\n',
  '# before new\nname: "新" # inline\nrank: 003\nlabels: [b, c]\n# after\n',
  "name: |-\n  title\n  second\nlabels: [a, {id: 1}]\nrank: 1.5\n",
  "'rank': -9\nlabels:\n- a\n- b\n- c\ntags: single\n",
  'rank: 9007199254740993\nlabels: []\n',
  'rank: 9007199254740992.0\nlabels: [false, 0, 1, null]\n',
  'labels: null\nstamp: 2025-01-02T00:30:00+03:00\n',
  'rank: 0x10\nstamp: 2025-01-01T22:00:00Z\n',
  'tags: [a, "é"]\nname: a\nlabels: ["a", "b"]\n',
  'tags: [z]\n"?": false\n"": 2\n',
  'name: >\n  two\n  words\n\n# trailing\nrank: null\n',
];
for(let i=0;i<multi.length;i++){
  const file=(j,eol)=>('---\n'+multi[j]+'---\n'+bodies[j%4]).replaceAll('\n',eol);
  const operations=multi.flatMap((_,j)=>multi.map((_,k)=>({
    op:'merge_records',path:'Books/N.md',base:file(i,'\n'),first:file(j,j%2?'\n':'\r\n'),second:file(k,k%2?'\r\n':'\n')
  })));
  rows.push({op:'collection',label:'styles',types:{'book.md':doc(spec)},operations});
}

const counts={strategies:0,merges:0,conflicts:0,field:0,frontmatter:0,body:0,path:0};
const failures=[],categories={};
for(const input of rows){
  const request={...input,operations:input.operations.map(op=>op.op==='merge_records'?{...op,op:'merge_details'}:op)};
  const [{results:expected}]=rustBatch([request]);
  const a=native(input),b=wasm(input);
  assert.deepEqual(b,a);
  for(const [i,want] of expected.entries()){
    const op=input.operations[i];
    if(op.op==='merge_records'){
      counts.merges++;
      for(const c of want.conflicts){counts.conflicts++;counts[c.kind]++;}
    }else counts.strategies++;
    const got=a.results[i];
    if(!isDeepStrictEqual(got,want)){
      const k=input.label.split(' ')[0]+' '+op.op;
      categories[k]=(categories[k]??0)+1;
      if(failures.length<512||categories[k]===1) failures.push({label:input.label,i,op,want,got});
    }
  }
}
const differences=Object.values(categories).reduce((a,b)=>a+b,0);
console.log('Typed merges vs Rust',JSON.stringify({...counts,differences}));
if(differences){
  writeFileSync('build/merge-diffs.json',JSON.stringify(failures,(_k,v)=>typeof v==='bigint'?v+'n':v,2)+'\n');
  console.log(categories);
  process.exitCode=1;
}
