// The test-only Rust adapter exposes AdmittedBasesView and the atom codec.
// Compare exact plans including unsupported projections and display slots.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';
const bin=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(bin),wasm=await wasmEngine(readFileSync(bin+'.wasm'));
let seed=0x14d2ac9;
const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/2**32);};
const pick=xs=>xs[random(xs.length)];
const atoms=[null,true,false,0,1,0.2,-3,-4.2,[],{},[null],{nested:1},['text'],[['link']],'','[]','[[]]','[[link]]',
  '[[a]] [[b]]','[]]','[[','![[img]]','[[P]] ',' [[]]','2026-01-01T00:00:00Z','0000-12-01','\u0000',
  'x'.repeat(4096),'x'.repeat(4097),'🧵'.repeat(1024),'🧵'.repeat(1025)];
for(const year of ['0001','0002','0099','0100','1234','1900','2000','2024','2025','9998','9999']){
  for(let month=0;month<=13;month++)for(const day of [0,1,28,29,30,31,32]){
    atoms.push(year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0'));
  }
}
const operations=[{op:'bases_atoms',values:atoms}];
const zones=['UTC','UTC','+05:30','-11:45','Z','utc','Australia/Melbourne','Pacific/Apia','Etc/UTC','America/New_York'];
const clocks=[0,-1,1781075828070,1798761600023,Date.parse('0001-12-01T02:00Z'),Date.parse('9999-01-15T03:00Z')];
const names=['status','note.status','note["state"]','note["dotted.name"]','note[""]','note.name','note[key]',
  'note.formula','file.name','value','index','acc','note["日本語"]','formula.option','note.nested.child','note["file.tags"]'];
const clauses=['note.status == "open"','note.status != ""','note.status.isEmpty()','date(due) < today()',
  'file.hasTag("task")','file.hasTag("#work/home")','file.hasTag("##task")','file.hasTag("")','file.hasTag()',
  'file.hasTag("a","b")','file.hasTag(variable)','file.hasProperty("Foo")','file.hasProperty(x)',
  'file.inFolder("Notes")','file.hasTag("#urgent") == false','true','false','!false','1',
  'false || unknown()','note.active','note.enabled == true','!note.due.isEmpty()','note.due.isEmpty() != false',
  'due != null','note["status"] == "open"','note["x"].isEmpty()','note.x == ""','note.cost > 0','field[other]',
  'note[key].isEmpty()','status == "a" || file.hasTag("B")','note["foo.bar"] != "é"','note["tag"] == "[[link]]"',
  'date(note.due) < today() + "1d"','date(due) == today() - "7 days"','date(due) >= today() + "3d"',
  'date(due).format("YYYY-MM-DD") == today().format("YYYY-MM-DD")',
  'date(due).format("YYYY-MM-DD") <= (today() + "7 days").format("YYYY-MM-DD")',
  'date(due).format("DD") < today().format("DD")','date(due) != today()','date(scheduled) > now()',
  'formula.condition','formula.dynamic','note.keys().contains("active")','items.map(value).isEmpty()',
  'file.ctime','file.mtime','file.tags.contains("task")','note.projects.contains("X")','formula.age >= 2'];
for(const name of names)for(const suffix of ['.isEmpty()',' == "done"',' != "x"','.isTruthy()',' == false'])clauses.push(name+suffix);
const selectors=['status','due','priority','projects','note.display','file.tags','file.mtime','file.ctime','file.size',
  'file.name','file.tasks','file.unknown','note["a.b"]','formula.age','formula.label','formula.dynamic',
  'formula.deep','formula.unavailable','formula.unknown','formula.all','formula.keys','formula.date','formula.repeat'];
const formulas={option:'status',condition:'file.hasTag("task") && due.isEmpty() == false',
  age:'note.age + note.delta',deep:'formula.age + 1',label:'file.name + note["name"]',dynamic:'note[key]',
  unavailable:'unknown()',all:'note',keys:'tags.map(value + index)',date:'date(due)',repeat:'formula.deep + formula.deep'};
const hints=[{},{due:'date',scheduled:'datetime'},{status:'link',state:'link'},{x:'datetime',status:'date'},{status:'checkbox',projects:'list'}];
const filter=()=>pick(clauses);
const chain=()=>({[pick(['and','or','not'])]:Array.from({length:random(5)},filter)});
const term=()=>({property:pick(selectors),direction:pick(['ASC','DESC'])});
function add(fields,view,extras={}){
  operations.push({op:'bases_plan',fields,view:{type:'table',...view},available:{tags:true},property_types:{},
    now_ms:1781075828070,timezone:'UTC',...extras});
}
for(const filter of clauses){
  for(const timezone of ['UTC','Australia/Melbourne','-05:00']){
    add({formulas},{filters:filter,order:['file.name','file.tags','file.ctime','formula.repeat']},
      {timezone,property_types:pick(hints)});
  }
}
for(let trial=0;trial<4200;trial++){
  const fields={formulas};
  if(random(3))fields.filters=random(2)?filter():chain();
  const view={order:Array.from({length:random(7)},()=>pick(selectors))};
  if(random(4))view.filters=random(2)?filter():chain();
  if(random(3))view.sort=Array.from({length:random(3)},term);
  if(random(3)===0)view.groupBy=term();
  if(random(3)===0)view.limit=random(22);
  if(random(5)===0)view.summaries={hours:pick(['Sum','Average','Count','Min'])};
  add(fields,view,{available:{tags:!!random(2),created:!!random(2),modified:!!random(2)},
    property_types:pick(hints),timezone:pick(zones),now_ms:pick(clocks)});
}
for(const n of [0,1,63,64,65]){
  add({},{filters:'file.hasProperty("other")',order:Array.from({length:n},(_,i)=>'col'+i)});
}
for(const n of [1,256,257,1024,1025]){
  add({},{order:['note.'+'x'.repeat(n)]});
  add({},{order:['file.name'],filters:'note["'+'x'.repeat(n)+'"].isEmpty()'});
}
for(const n of [11,12,13,14,15,16,17,21,35]){
  add({},{filters:'!'.repeat(n)+'true',order:['file.name']});
  add({},{filters:Array(n).fill('status == "open"').join(' || '),order:['file.name']});
}
for(const n of [31,32,33,64,65,127]){
  function tree(k){return k===1?'true':{and:[tree(k>>1),tree(k-(k>>1))]};}
  add({},{filters:tree(n),order:['file.name']});
}
for(const [fields,view] of [
  [{formulas:{a:'formula.b',b:'formula.a'}},{order:['formula.a']}],
  [{formulas:{a:'formula.b',b:'formula.a'}},{order:['file.name']}],
  [{filters:{or:[]}},{order:[]}],[{},{type:'grid'}],
  [{},{order:['file.tasks'],sort:[{property:'file.tasks'}]}],
  [{},{order:['file.tags'],groupBy:{property:'file.ctime'}}],
  [{},{order:['file.tasks'],limit:-1}],[{},{order:['file.name'],limit:1.5}],
  [{},{order:['file.name'],summaries:{hours:'Nope'}}]
])add(fields,view);
const failures=[];
const totals={atoms:0,views:0,admitted:0,refused:0,projections:0,semantic:0,unavailable:0,days:0,differences:0};
for(let first=0;first<operations.length;first+=96){
  const batch=operations.slice(first,first+96);
  const [{results}]=rustBatch([{files:{},operations:batch}]);
  const got=native.batch(batch);
  assert.deepEqual(wasm.batch(batch),got);
  assert.equal(got.length,results.length);
  for(const [i,want] of results.entries()){
    if(want.atoms)totals.atoms+=want.atoms.length;
    else{
      totals.views++;
      if(want.refusal)totals.refused++;
      else{
        totals.admitted++;
        if(!want.projection.refusal)totals.projections++;
        if(!want.semantic.refusal)totals.semantic++;
        totals.unavailable+=want.unavailable.length;
        if(JSON.stringify(want.candidate).includes('"date_day"'))totals.days++;
      }
    }
    if(isDeepStrictEqual(want,got[i]))continue;
    totals.differences++;
    if(failures.length<500)failures.push({case:first+i,op:batch[i],want,got:got[i]});
  }
}
console.log('Bases plans',totals);
if(failures.length){
  writeFileSync('build/bases-plan-differences.json',JSON.stringify(failures,null,2));
  for(const {case:id,want,got} of failures.slice(0,4)){
    const keys=[...new Set([...Object.keys(want),...Object.keys(got)])].filter(k=>!isDeepStrictEqual(want[k],got[k]));
    const key=keys[0];
    console.error(id,keys.join(','),JSON.stringify([want[key],got[key]]).slice(0,360));
  }
  process.exitCode=1;
}
