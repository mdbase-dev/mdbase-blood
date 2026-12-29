// Compare the actual compiler output on both backends to the Rust compiler,
// then check the provider separately against full evaluation on every input.
import {strict as assert} from 'node:assert';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch,instant} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const type=readFileSync('examples/tasks/_types/task.md','utf8');
const typed=type.replace('read_defaults: {priority: 3}', 'read_defaults: {priority: 3, status: open}')
  .replace('modified: {type: string, format: date-time}', 'nested: {type: object, properties: {when: {type: string, format: date-time}}}');
const cases=[];
const add=(where,extra={})=>cases.push({where,...extra});
const atoms=[
  'true','false','status == "done"','status != "done"','active == true','!active','false == active',
  'record.status == "open"','"open" != raw.status','priority > 2','3 == priority','priority == null',
  'raw.priority == "high"','title in ["todo", "next"]','"work" in tags','has(raw.status)',
  'created == "2024-11-30T00:00:00Z"','raw.created != "2024-11-30T00:00:00Z"',
  'raw.nested.when == "2024-11-30T00:00:00Z"','nested.when == false','nested.title != "status"',
  'title.contains("ΟΣ")','title.lower().contains("οσ")','raw.status.contains("Open")',
  'record.status.lower().contains("Open")','raw.nested.status.contains("open")','tags.contains("work")',
  'file.body.contains("Hello")','file.body.lower().contains("world")','file.body.contains("Σ")',
  'file.hasTag("stuff")','file.tags.contains("help")','file.embeds.size() > 1','size(file.backlinks) > 0',
  'file.path == "Work/A.md"','file.basename.contains("Foo")','file.folder.lower().contains("work")',
  'file.inFolder("/Work///")','file.inFolder("/")','file.inFolder("Work")','file.inFolder("Work/Next")',
  'file.hasLink("[[Target]]")','file.links.contains(link("[[/Target.md]]"))','"[[Target]]" in file.links',
  'file.hasLink("Folder/../Target.md")','file.hasLink("../Target")','file.hasLink("./Target")',
  'file.hasLink("[[../x]]")','file.hasLink("https://example.test")','link("[[Target]]").asFile().path == "Target.md"',
  'date(now()) == today()','file.mtime == now()','today() > date("2019-05-23")','1 / 0 > 2',
  'this.title == title', 'raw.?status.orValue("open") == "done"', 'file["body"].contains("world")',
  'file[field] == true','[file].exists(f, f.body.contains("world"))','[raw].all(file, file.links == null)',
  'size([file][0]) > 1','"mt" + "ime" in file','{"x":file}.x.links.size() > 1','has(file.embeds)',
  'file.ext.lower().contains("m")','file.name.contains("A")','file.path.contains(".md")',
  'file.body.lower().contains("ς")','file.body.lower().contains("world\\u0000")',
  'file.hasLink("[[Sub/../Target#heading|Alias]]")','"x" in file', 'file == raw',
  'file.?path.orValue("") == "Work/Foo.md"', 'record.tags == ["work"]','dyn(file).body == ""'
];
for(const a of atoms)add(a);
for(const a of ['due','raw.due','record.due','created','file.path','file.folder','nested.when']){
  for(const op of ['<','<=','>','>=','==','!=']){
    add(a+' '+op+' "2024-11-30"');
    add('"2024-11-30" '+op+' '+a);
    add(a+' '+op+' "2024-1-2"');
  }
}
let x=0x7a50c8;
function random(n){x=(Math.imul(x,1664525)+1013904223)>>>0;return x%n;}
function atom(){return atoms[random(atoms.length)];}
for(let i=0;i<410;i++){
  const a=atom(),b=atom(),c=atom();
  const expr=['!('+a+')','('+a+') && ('+b+')','('+a+') || ('+b+')',
    '!('+a+' && ('+b+' || '+c+'))','('+a+' && '+b+') && ('+c+' && active == false)',
    '(status == "open" && '+a+') || (active == true && '+b+')'][i%6];
  add(expr,[{}, {types:['tASK']},{types:['task','Book']},{types:['Task','TASK','unmatched']},{types:[]}][i%5]);
}
for(const expr of atoms){
  add('true',{projections:{sample:expr},select:['projection.sample']});
  add('true',{select:[{name:'column',expr}]});
}
for(const extra of [{},{include_body:true},{types:['task']},{context:{this:{path:'Work/A.md'}}},
    {select:['file.mtime']},{order_by:[{field:'file.mtime'}]},{group_by:[{field:'file.tags'}]},
    {summaries:[{field:'file.body',function:'count'}]},{select:['file.body']},{select:['file.links']},
    {projections:{a:'file.mtime'},select:['projection.a']},{select:['status'],types:['TASK','Other']}]) cases.push(extra);

const fixtures=[
  ['Work/A.md',{type:'task',title:'ΟΣ',status:'open',active:true,priority:1,due:'2024-11-30',tags:['work','foo']},'Hello world [[Target]] #help'],
  ['Work/Next/B.md',{type:'task',title:'λίθος ΟΣ',status:'done',active:false,priority:5,due:'2023-03-03',created:'2024-11-30T00:00:00Z'},'![[Image.png]] [[../../Target]]'],
  ['Target.md',{type:'task',title:'Target',status:'done',active:true,due:'2028-08-01',nested:{when:'2024-11-30T00:00:00Z',title:'ok'}},'Σ Hello\u0000world [[Work/Next/B]]'],
  ['Work/Foo.md',{type:'task',priority:'high',active:null,title:'Foo',tags:{work:true}},'World\n#stuff [[../Target#tag|Alias]]'],
  ['Work/C.md',{type:'task',status:null,due:'2024-12-99',title:['ΟΣ'],active:'false'},''],
  ['X/Other.md',{title:'todo',due:9,field:'mtime',status:true,active:1},'[[/Target.md]] [x](/Work/A.md)'],
  ['Empty.md',{},'Hello world'],
  ['Elsewhere.md',{title:'next',status:'open',tags:['work']},'[[Target]]'],
];
const documents=Object.fromEntries(fixtures.map(([path,value,body])=>[path,'---\n'+JSON.stringify(value)+'\n---\n'+body]));
let plans=0,exact=0,partial=0,scans=0,matches=0,extra=0;
const failures=[],totals={};
const provider=!process.argv.includes('--only-compiler');
for(const [label,resources] of Object.entries({
  plain:{}, task:{'_types/task.md':type}, defaults:{'_types/task.md':typed},
  ids:{'_types/task.md':typed,'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  id_field: uid\n'}
})){
  const files={...resources,...documents};
  for(let i=0;i<cases.length;i+=24){
    const inputs=cases.slice(i,i+24);
    const operations=inputs.map(q=>({...q,op:'explain_query'}));
    const req={op:'collection',files,operations};
    const rust=rustBatch([req])[0].results;
    const a=native.batch([req])[0].results,b=wasm.batch([req])[0].results;
    assert.deepEqual(a,b);
    for(const [j,want] of rust.entries()){
      const got=a[j],op=operations[j];
      if(!want.valid || !isDeepStrictEqual(want,got)){
        failures.push({label,op,want,got});
        continue;
      }
      plans++;
      if(got.exact)exact++;
      else if(got.candidate.kind==='all')scans++;
      else partial++;
      totals[got.candidate.kind]=(totals[got.candidate.kind]??0)+1;
    }
    if(provider){
      const queries=inputs.map(({types,where})=>({op:'query',types,where,clock:instant}));
      const ref=rustBatch([{...req,operations:queries}])[0].results;
      const probe={...req,operations:queries.map(q=>({...q,op:'query_candidates'}))};
      const hits=native.batch([probe])[0].results;
      assert.deepEqual(hits,wasm.batch([probe])[0].results);
      for(const [j,r] of ref.entries()){
        const hit=hits[j];
        if(!hit?.valid || !r?.valid || r.paths.some(p=>!hit.paths.includes(p)) ||
            (hit.exact && !isDeepStrictEqual(hit.paths,r.paths))){
          failures.push({label,query:queries[j],plan:a[j],hit,want:r?.paths});
        }else{
          matches+=r.paths.length;
          extra+=hit.paths.length-r.paths.length;
        }
      }
    }
  }
}
console.log('Query compiler vs Rust',JSON.stringify({plans,exact,partial,scans,matches,extra,totals,differences:failures.length}));
if(failures.length){
  writeFileSync('build/candidate-diffs.json',stringify(failures,2)+'\n');
  process.exitCode=1;
}
