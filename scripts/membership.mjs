// Type inference and the replay-stability check for membership predicates.
// Derive all expected registrations, names and structured diagnostics from
// the pinned Core, including failure cases and ambiguous alternatives.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const groups=[];
const type=(name,match)=>'---\nkind: mdbase.type\nname: '+JSON.stringify(name)+
  '\nmatch: '+JSON.stringify(match)+'\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
const path='Books/Fiction/Trial.md';
const catalog={op:'catalog'};
const record=frontmatter=>({op:'get_types',path,frontmatter});
function add(label,types,settings,records=[]){
  const config='spec_version: "0.3.0"\nsettings: '+stringify(settings)+'\n';
  groups.push({label,op:'collection',types,config,operations:[catalog,...records.map(record)]});
}
const exprs=new Set();
const timestamp='timestamp("2024-01-01T00:00:00Z")';
const sources=[
  'file','dyn(file)','[file][0]','[file][1]','[file][raw.at]','[raw, file][raw.at]',
  '[{},{o:file}][raw.at].o','[file,raw].filter(x,true)[1]','[file].map(x,{o:x})[0].o',
  '[file].map(x,true,x)[2]','[raw, file].filter(x,true)[raw.at]','([raw]+[file])[0]',
  '{f:file}.f','{"x":file,"n":raw}["x"]','{"x":file,"n":raw}[raw.key]',
  '{raw.key:file}.f','{"f"+"ile":file}.file','{1:file}[1]','{1:file}[2]',
  '(true ? raw : file)','(true ? '+timestamp+' : file)','(true ? {f:raw} : {f:file}).f',
  'optional.of(file).value()','optional.ofNonZeroValue(file).value()',
  'optional.of(raw).orValue(file)','optional.none().or(optional.of(file)).value()',
  'asFile("books")','raw.file','file.path','[1].map(file,file)[0]',
];
for(const s of sources){
  for(const test of ['$.path','$.backlinks','$.mtime','$.ctime','$.hasLink("Book")','has($.mtime)','$["m"+"time"]',
    '$["pa"+"th"]','$[""]','$[1]','$[raw.key]','size($)','$ == {}','"ctime" in $','raw.key in $',
    '$.exists(k,true)','[$].all(v,has(v.backlinks))','$ == file','[$].map(x,[x]).exists(a,a[0].mtime == 1)']){
    exprs.add(test.replaceAll('$',s));
  }
}
for(const s of [timestamp,'now()','raw.timestamp','startOfDay(today())','today()','('+timestamp+' - '+timestamp+')',
  'optional.of('+timestamp+').value()','(true ? file : '+timestamp+')','[1,'+timestamp+'][raw.index]',
  '{"x":'+timestamp+'}[raw.key]','['+timestamp+'].filter(x,true)[1]']){
  for(const test of ['date($)','startOfDay($)','$.date()','date($ + duration("1s"))','[$].exists(x,date(x) == today())',
    'date([$][0])','date([1].map(x,$)[0])','date({t:$}.t)'])exprs.add(test.replace('$',s));
}
for(const expr of ['now() == today() || file.backlinks == file.ctime || file.mtime == raw.x',
  'file["*"]','"m"+"time" in file','[file].all(file, file.mtime != null)','[raw].exists(file, file.mtime == 0)',
  '[file].exists(f, [raw].all(f,f.mtime == 1))','[raw].exists(f,[file].exists(f,f.mtime == 1))',
  'file.?mtime','file[?"mtime"]','file[?raw.key]','file == raw && file.ctime == now()',
  'date(now()) == startOfDay(now())','size(file) > 0','[file].exists(f, size(f) > 0)'])exprs.add(expr);
for(const expr of exprs){
  for(const settings of expr.includes('date')||expr.includes('startOfDay')?[{},{timezone:'UTC'}]:[{}]){
    add('expr '+expr,{'rule.md':type('rule',{expr})},settings);
  }
}

const fields=[null,false,true,0,1,-1,0.5,'','a','Author','Écume','author',[],['a'],['a','b'],['b','a','a'],{x:'a'},{eq:'a',z:1}];
const people=[{name:'a'},{name:'b'}];
const records=[{},...fields.map((a,i)=>({a,group:i%3?'Author':'Unknown',authors:people.slice(0,i%3),metadata:{'my.field':a}}))];
for(const key of ['eq','neq','lt','lte','gt','gte','contains','containsAll','containsAny','startsWith','endsWith','matches','exists','unknown']){
  const types=Object.fromEntries(fields.map((x,i)=>[i+'.md',type('rule'+i,{where:{a:{[key]:x}}})]));
  add('where '+key,types,{},records);
}
const rules=[{}, {path_glob:'Books/*/*.md'},{path_glob:'**/*.yaml'},{path_glob:['Books/**','*.md']},
  {fields_present:['a']},{fields_present:['/metadata/my.field']},{fields_present:['authors[].name']},
  {where:{'authors[].name':{exists:true}}},{where:{'/authors/1/name':'b'}},{where:{a:null}},
  {where:{a:{eq:'a',z:1}}},{where:{a:{exists:true,neq:'a'}}},{expr:'raw.group == "Author"'},
  {expr:'file.path == "Books/Fiction/Trial.md"'},{expr:'raw.a'},{expr:'file.name == "Trial"'},
  {expr:'raw.a.lower() == "author"'},{expr:'raw.a == null || raw.a > 1'},
  {where:{a:1},expr:'raw.unknown'},{fields_present:['a'],expr:'[a].exists(y,y==true)'}];
const docs=Object.fromEntries(rules.map((rule,i)=>[i+'.md',type(['Édition','Nota','Lecture','日本語','İstanbul','İ','Ος','Straße'][i]??'kind'+i,rule)]));
const ids=['édition','ÉDITION','İ','i̇','ΟΣ','οσ','日本語','straße','STRASSE','NOta','different',''];
for(const keys of [null,[],['group'],['type','group','types'],['/odd','a.b']]){
  const declarations=[...ids,...invalidDeclarations(),...ids.map(x=>[x,'nota','Édition',x])];
  const rows=[...records,...declarations.map((type,i)=>({type,types:declarations[i%9],group:type,'/odd':type,'a.b':type}))];
  add('membership '+JSON.stringify(keys),docs,keys?{explicit_type_keys:keys}:{},rows);
}
function invalidDeclarations(){return [null,1,false,{},['Édition',false],['unknown','nota'],[],[1],{name:'nota'}]}

function normalize(row){
  const diagnostics=row.diagnostics.map(({message,...issue})=>issue);
  return {types:row.types,diagnostics};
}
let catalogs=0,inferred=0,rejected=0,bindings=0;
const failures=[],categories={};
for(let i=0;i<groups.length;i+=32){
  const requests=groups.slice(i,i+32);
  const oracle=rustBatch(requests),a=native.batch(requests);
  assert.deepEqual(wasm.batch(requests),a);
  for(const [j,input] of requests.entries()){
    for(const [k,op] of input.operations.entries()){
      const want=normalize(oracle[j].results[k]),got=normalize(a[j].results[k]);
      if(!k) {
        catalogs++;
        if(!want.types.length)rejected++;
        bindings+=want.diagnostics.filter(d=>d.code==='nondeterministic_match').length;
      }else inferred++;
      if(!isDeepStrictEqual(want,got)){
        const category=input.label.split(' ')[0];
        categories[category]=(categories[category]??0)+1;
        failures.push({label:input.label,op,config:input.config,want,got});
      }
    }
  }
}
console.log('Membership vs Rust',JSON.stringify({catalogs,inferred,rejected,bindings,differences:failures.length,categories}));
if(failures.length){
  writeFileSync('build/membership-diffs.json',stringify(failures,2)+'\n');
  process.exitCode=1;
}
