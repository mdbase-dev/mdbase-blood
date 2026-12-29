// Core catalog outcomes, stable diagnostic fields and digests. Wording is
// local to the implementation. Even rejected types must leave usable siblings.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const doc=v=>'---\n'+Object.entries(v).filter(([,x])=>x!==undefined).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\nDescription.\n';
const dialect='json-schema-2020-12';
const inline=value=>({dialect,value});
const schema=inline({type:'object',properties:{title:{type:'string'},count:{type:'integer'},due:{type:'string',format:'date'},labels:{type:'array'}}});
const base={kind:'mdbase.type',name:'book',version:1,schema};
const def={kind:'mdbase.contract',id:'lib.item',contract_type:'record',version:'1.2.0',
  record_schema:inline({type:'object',required:['name'],properties:{name:{type:'string'},tags:{type:'array'}}})};
const entry={contract:'lib.item',version:'^1.0.0',fields:{name:'title'}};
const typeKey='_types/item.md',contractKey='_contracts/lib.item.md',configKey='mdbase.yaml';
const typeFiles=v=>({[typeKey]:doc({...base,...v})});
const addType=(k,v,extra={})=>add(k,{...typeFiles(v),...extra});
const groups=[];
const catalog={op:'catalog'};
function add(label,files,operations=[catalog]){
  groups.push({label,op:'collection',files,resources:Object.fromEntries(Object.entries(files).filter(([k])=>k.endsWith('.json'))),operations});
}
const invalid=[null,false,42,1.5,'',' ','value',[],{},[{}]];
const config=(settings,extra={})=>({[configKey]:stringify({spec_version:'0.3.0',settings,...extra})});
for(const [key,choices] of Object.entries({
  types_folder:['x','/home/nested/','x/../y','/','_CONTRACTS','a//b','foo/.'],
  contracts_folder:['x','///a/','..','_Types','/x//y/'],
  validation:['error','warn','off','warning','ERROR'],default_validation:['warn','off'],
  timezone:['UTC','Australia/Melbourne','America/New_York','Asia/Kathmandu','Etc/GMT+1','local','UTC+1'],
  explicit_type_keys:[['kind'],['x','y'],['type',9]],record_extensions:[['md','.yaml'],['.txt'],[null]],
  id_field:['name','a.b'],exclude:[['a?'],['**/*.tmp'],['[z-a]'],['/abc'],[42]],
  nonexistent:[1],'x-private':[3]})) {
  for(const v of [...invalid,...choices]) add('settings '+key,{...config({[key]:v}),...typeFiles({})});
}
for(const src of ['','[bad','{}','version: 0.3.0','spec_version: "0.2.1"','spec_version: 3','spec_version: 0.3.0\nextra: true','spec_version: 0.3.0\nx-a: []'])add('config',{[configKey]:src});
for(const val of invalid) add('settings',config(val));
for(const src of ['','# plain','---\n[invalid\n---\n','---\n- item\n---','---\nname: hello\n---\n']) {
  add('frontmatter',{[typeKey]:src,[contractKey]:src});
}
for(const key of ['kind','name','version','description','x-a','other','match','schema','lifecycle','collection','implements']) {
  for(const value of [...invalid,undefined]) addType(key,{[key]:value});
}
for(const name of ['book','BOOK','Book','notebook','Écrit','écrit','İ','i̇','STRASSE','Straße','ὈΣ','ὀς']){
  addType('unicode-collision',{name},{'_types/other.md':doc({...base,name:name.toLowerCase()})});
  addType('duplicate-failed',{name},{'_types/other.md':doc({...base,name,match:{unknown:true}})});
}
for(const [key,choices] of Object.entries({
  path_glob:['**/*.md','**','[' ,'/abs','[z-a]','a**b',['a*','b'],['x',1]],
  fields_present:[['author[].name','/weird.key','foo:bar','x-y'],['bad field'],['a..b'],['[0]'],['.'],['!'],['foo',1]],
  where:[{title:{matches:'(main'}},{labels:{matches:'^foo$'}},{due:{matches:42}},{count:{eq:2}}],
  expr:['true','1 +','now()','today()','file.ctime == file.mtime','file.backlinks.size() > 0','file["mtime"] != null',
    'raw.title == "Book"',{$expr:'true'},{$expr:1},{$expr:'now()'}],
  extra:[1],'x-plugin':[1]})){
  for(const v of [...invalid,...choices])addType('match.'+key,{match:{[key]:v}});
}
for(const [key,choices] of Object.entries({
  unique:[[{field:'name'}],[{field:'a[].b',scope:'collection',enforce:'write'}],[{field:'name',scope:'path_glob',path_glob:'foo/**'}],
    [{field:'name',scope:'any'}],[{field:'thing',enforce:'error'}],[{field:'a b'}],[{field:'x',scope:'path_glob'}],
    [{field:'x',scope:'path_glob',path_glob:'[z-a]'}],[{field:'/p',enforce:false}]],
  merge:[{title:'union'},{title:'min',count:'max'},{title:'overwrite'},{'a.b':'conflict'},{'/a~1b':'min'},{'/a/b':'max'}],
  read_defaults:[{title:'default'}],links:[{item:{validate_exists:true}}],extension:[{'x-y':2}],
  path:[{fields:['title']},{pattern:'Books/{title}.md',fields:['title']},{pattern:'Books/{title}.md',fields:['title','title']},
    {pattern:'Books/{count}.md',fields:['count']},{pattern:42},{extra:1,'x-ignored':1},
    {pattern:'{due:YYYY-MM-DD}.md',fields:['due']},{pattern:'../x.md'},{pattern:'x.md',fields:1}]
}))for(const v of [...invalid,...choices]) addType('collection.'+key,{collection:{[key]:v}});
const action={set:{title:{literal:'thing'}}};
for(const event of ['on_create','on_update','on_read']){
  for(const value of [...invalid,action,[action,action],[action,null],{set:{}},{set:{'a..b':{now:true}}}])addType('lifecycle.'+event,{lifecycle:{[event]:value}});
  for(const test of [...invalid,'true','1 +',{$expr:'1+1==2'},{$expr:'('}])addType('guard.'+event,{lifecycle:{[event]:{...action,if:test}}});
  for(const k of ['now','uuid','ulid','today','literal','slugify','copy','bad']){
    for(const v of [true,false,1,'title',null,[],{},'foo'])addType('provider.'+event+'.'+k,{lifecycle:{[event]:{set:{title:{[k]:v}}}}});
  }
}
for(const ref of ['../schemas/sample.json','/schemas/sample.json','../schemas/absent.json','https://example.invalid/a','../../escape.json']) {
  for(const fragment of ['','#/entry','#/properties/title','#/absent']) {
    const wrapper={dialect,ref:ref+fragment};
    const entry={type:'object',properties:{title:{$ref:'#/properties/title'}}};
    const root={...schema.value,entry};
    addType('schema.ref',{schema:wrapper,collection:{path:{pattern:'Books/{title}.md',fields:['title']}}},{'schemas/sample.json':stringify(root)});
    add('contract.ref',{[contractKey]:doc({...def,record_schema:wrapper}),'schemas/sample.json':stringify(root)});
  }
}
for(const key of ['kind','id','version','contract_type','record_schema','binding_schema','description']){
  for(const v of [...invalid,undefined,'UPPER','a b','a.b','1.2.3-alpha+abc','1.2.3+build.2','1.02.3',inline(true),inline({type:'bad'}),{dialect,ref:'missing.json'}]){
    add('contract.'+key,{[contractKey]:doc({...def,[key]:v})});
  }
}
for(const version of ['1.2.3','1.2.3+data','1.2.3-alpha.1','1.0.0','1.2.0','1.2.0+meta','2.0.0']) {
  for(const changed of [false,true]){
    addType('contract.duplicate',{implements:[entry]},{
      [contractKey]:doc(def),'_contracts/first.md':doc({...def,version,...changed?{record_schema:inline(false)}:{description:'Ignored'}}),
      '_contracts/last.md':doc(def),'_contracts/z.md':doc({...def,id:'a.earlier'})});
  }
}
const bindings={[contractKey]:doc(def)};
for(const v of [...invalid,undefined,[],[null],[{}],[entry,entry],[entry,{...entry,version:'*'}],['x',entry],[entry,{...entry,contract:'different'}]]) {
  addType('implements',{implements:v},bindings);
}
for(const [key,choices] of Object.entries({
  contract:['another','lib.item','LIB.item'],
  fields:[{name:'title'},{name:'a.b'},{name:'labels[].value'},{name:'title x'},{name:1,extra:2},{missing:'bad'},
    {name:'/count','tags':'/labels'}, {'/name':'title'},{'name.child':'title'},{'':'title'},{name:'title',tags:4}],
  version:['1.2.0','1.2.0+build','*','1','1.x','^1.0.0','~1.2.0','>=1.0.0 <2.0.0','>=1.0.0  <2.0.0','1.0.0 <2.0.0',
    '2.0.0','>=1.2.0','>1.2.0',' ^1.1.1 ','=1.2.0','>=1.2.0-alpha <1.2.0','^1.2.0||^2.0.0'],
  binding:[{some:true},{value:'str'}]
})){
  for(const v of [...invalid,...choices,undefined]) {
    const item={...entry,[key]:v};
    for(const d of [def,{...def,contract_type:'event'},{...def,contract_type:'action'},
      {...def,binding_schema:inline({type:'object',required:['some','other'],properties:{some:{type:'boolean'}}})}]){
      addType('implements.'+key,{implements:[item]},{[contractKey]:doc(d)});
    }
  }
}
for(const folder of ['_types','custom/defs']){
  const files={...config({types_folder:folder}),[folder+'/item.md']:doc({...base,name:'Édition'}),[folder+'/taken.md']:'contents'};
  const names=[...invalid,undefined,'title','a/b','../abc','a\\b','a:b','a*b','CON','con.x','good','ÉDITION','édition','taken','x'.repeat(300)];
  const documents=['','hello','---\nbad: [\n---',doc({name:'abc'}),...names.map(name=>doc({kind:base.kind,name}))];
  add('new type',files,[catalog,...documents.map(doc=>({op:'new_type_file',doc}))]);
}

function project(row,op){
  const result=structuredClone(row);
  if(op.op==='catalog') {
    for(const key of ['records','resources','record_extensions','valid']) delete result[key];
  }
  if(result.error) delete result.error.message;
  for(const item of result.diagnostics??result.issues??[]) delete item.message;
  return result;
}
const differences=[],categories=new Map();
let checked=0,registered=0,implemented=0,diagnosed=0;
for(let i=0;i<groups.length;i+=64){
  const inputs=groups.slice(i,i+64);
  const oracle=rustBatch(inputs),a=native.batch(inputs);
  assert.deepEqual(wasm.batch(inputs),a);
  for(const [j,input] of inputs.entries()){
    for(const [k,op] of input.operations.entries()){
      const want=project(oracle[j].results[k],op),got=project(a[j].results[k],op);
      checked++;
      registered+=want.types?.length??0;
      implemented+=want.implementations?.length??0;
      diagnosed+=want.diagnostics?.length??0;
      if(!isDeepStrictEqual(got,want)){
        differences.push({label:input.label,op,files:input.files,want,got});
        categories.set(input.label,(categories.get(input.label)??0)+1);
      }
    }
  }
}
console.log('Catalog vs Rust',JSON.stringify({checked,registered,implemented,diagnosed,differences:differences.length}));
if(differences.length){
  writeFileSync('build/catalog-diffs.json',stringify(differences,2)+'\n');
  console.log(Object.fromEntries(categories));
  process.exitCode=1;
}
