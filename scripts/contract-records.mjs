// Public contract records API against Rust, including field aliases,
// optional values, path storage and promotions of untyped documents.
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine,plan,nextFiles} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';
const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const folder='examples/contracts/';
const example=Object.fromEntries(readdirSync(folder,{recursive:true}).filter(p=>/\.(md|yaml)$/.test(p)).map(p=>[p,readFileSync(folder+p,'utf8')]));
const contract='demo.reading',version='1.0.0',path='Cards/The Waves.md';
const local='_types/book.md',def='_contracts/reading.md',config='mdbase.yaml';
const type=example[local],schema=example[def];
const read={op:'get_contract',contract,version,path};
const write={...read,op:'map_contract_write',fields:{title:'Other',finished:true}};
const create={...write};delete create.path;
const groups=[];
function add(label,files,operations) {
  const resources=Object.fromEntries(Object.entries(files).filter(([key])=>key.endsWith('.json')));
  groups.push({label,op:'collection',files,resources,operations});
}
function changes(selection=write) {
  const edits=[{},{title:'Hello 🎈'},{title:null},{title:false},{title:''},{pages:4},{pages:-1},
    {pages:4.2},{tags:[]},{tags:['a',null]},{tags:['x','y']},{finished:1},{finished:true},
    {title:'Example',pages:72},{title:'Reading',finished:true,tags:['book'],pages:2},
    {unmapped:{'un/known~':false}},{title:'Keep',other:{}},{tags:null},{extra:[{}]}];
  return [...edits.map(fields=>({...selection,fields})),
    ...[['title'],['tags'],['/finished'],['/pages'],['other'],['/un~1mapped'],['finished','tags'],['tags','/tags'],['/pages','pages']].map(unset=>({...selection,fields:{},unset})),
    {...selection,fields:{finished:true},unset:['/finished']},
    {...selection,fields:{title:'Changed'},unset:['finished']}];
}
const other=type.replace('name: book','name: second');
const both={...example,'_types/second.md':other};
const collections={
  original:example,
  noDefault:{...example,[local]:type.replace('read_defaults: {read: false}','read_defaults: {}')},
  multiple:both,
  ambiguous:{...both,[path]:example[path].replace('type: book','types: [book, second]')},
  untyped:{...example,[path]:'# Plain Markdown\n'},
  noMetadata:{...example,[path]:'---\nshelf: Local\n---\n'},
  customKeys:{...example,[config]:example[config]+'settings: {explicit_type_keys: [kind]}\n'},
  noKeys:{...example,[config]:example[config]+'settings: {explicit_type_keys: []}\n'},
  inferred:{...example,[local]:type.replace('version: 1\n',"version: 1\nmatch: {path_glob: 'Cards/*.md'}\n"),[path]:example[path].replace('type: book\n','')},
  inferredByValue:{...example,[local]:type.replace('version: 1\n',"version: 1\nmatch: {where: {read: {eq: false}}}\n"),[path]:example[path].replace('type: book','read: false')},
  pathValue:{...example,[local]:type.replace('  read_defaults: {read: false}',"  path: {pattern: 'Cards/{read}.md', fields: [read]}").replace('title: book.name','title: read').replace('finished: read','finished: book.read').replace('read: {type: boolean}','read: {type: string}')},
  scalar:{...example,[path]:example[path].replace('{name: The Waves, edition: 1931}','42')},
  null:{...example,[path]:example[path].replace('{name: The Waves, edition: 1931}','null')},
  array:{...example,[local]:type.replace('book.name','/book/0/name').replace('book.length','/book/1').replace('type: object\n        properties:','type: array\n        properties:'),[path]:example[path].replace('{name: The Waves, edition: 1931}','[{name: Lighthouse, sibling: x}, 21]')},
  pointer:{...example,[local]:type.replace('title: book.name',"'/title': '/book/name'").replace('finished: read',"'/finished': '/read'").replace('pages: book.length',"'/pages': '/book/a~1b~0'")},
  undeclared:{...example,[local]:type.replace('book.name','bad.prop')},
  missing:{...example,[def]:schema.replace('demo.reading','demo.unrelated')},
  binding:{...example,[local]:type.replace('    fields:',"    binding: {other: option}\n    fields:")},
  defaults:{...example,[local]:type.replace('read_defaults: {read: false}',"read_defaults: {read: false, book: {name: Anonymous, length: 42}}"),[path]:'---\ntype: book\n---\n'},
  sibling:{...example,[local]:type.replace('pages: book.length','pages: read').replace('finished: read','finished: book.done'),[path]:example[path].replace('edition: 1931','edition: 1931, done: false')},
};
for(const [label,files] of Object.entries(collections)){
  const requests=[read,...changes(),...changes(create),{...write,promote:true},{...write,promote:true,type:'book'}];
  for(const select of [{version:'^1.0.0'},{version:'1.0.0+build.3'},{version:'1.2.3'},{version:'1.0.0-beta.0'},
      {version:''},{type:'second'},{type:'bOoK'},{type:'wrong'},{contract:'demo.empty'},{path:'absent.md'}]){
    for(const base of [read,write])requests.push({...base,...select});
  }
  add(label,files,requests);
}

// Composite schemas and escaped references exercise all three spellings
// independently of the field names in the bundled example.
const publicShape={type:'object',properties:{title:{type:'string',minLength:1},pages:{type:'integer',minimum:1},
  finished:{type:'boolean'},tags:{type:'array',items:{type:'string'}}},required:['title']};
const localShape={type:'object',properties:{book:{type:'object'},topics:{type:'array'},read:{type:'boolean'}}};
const inline=(source,node)=>source.replace(/  value:\n[\s\S]*?(?=\n(?:---|collection:))/, '  value: '+JSON.stringify(node));
const reference=(source,ref)=>source.replace(/  value:\n[\s\S]*?(?=\n(?:---|collection:))/, '  ref: '+JSON.stringify(ref));
const composite=shape=>({allOf:[{$ref:'#/$defs/shared'}],$defs:{shared:shape}});
const optional={...publicShape,properties:{...publicShape.properties,rating:{type:'object'},'word/count':{type:'integer'}}};
const remote='schemas/definition.json';
const merged={...optional,properties:{...optional.properties,title:{$ref:'#/$defs/title'}}};
const fragments={...example,[def]:reference(schema,'../'+remote+'#/$defs/entry'),[remote]:JSON.stringify({$defs:{
  entry:merged,title:{type:'string',minLength:2}
}})};
const nested={...example,[def]:inline(schema,optional),
  [local]:type.replace('      pages: book.length',"      rating.score: '/book/score'\n      '/word~1count': '/book/word.count'\n      pages: book.length")};
const richer=[
  ...changes(),{...write,fields:{rating:{score:0},'word/count':127}},{...write,fields:{rating:{score:0,extra:true}}},
  {...write,fields:{rating:{}}},{...write,fields:{'word/count':1}},{...write,fields:{'word/count':'two'}},
  {...write,fields:{rating:{score:null}},unset:['/rating/score']},{...write,fields:{},unset:['rating.score']},
  {...write,fields:{title:'short',pages:12,finished:true},unset:['tags']},{...write,fields:{title:'B'}},
];
for(const [label,files] of Object.entries({
  nested,fragments,
  'public allOf':{...example,[def]:inline(schema,composite(publicShape))},
  'local allOf':{...example,[local]:inline(type,composite(localShape))},
  'local pointer':{...example,[local]:reference(type,'../'+remote+'#/$defs/entry'),[remote]:JSON.stringify({$defs:{entry:{$ref:'#/$defs/local'},local:localShape}})},
  'map list member':{...example,[local]:type.replace('title: book.name','title: topics[]')},
  'malformed map':{...example,[local]:type.replace(/    fields:\n[\s\S]*?\n---/,'    fields: false\n---'),[def]:inline(schema,{...publicShape,required:[]})},
  'promote existing':{...example,[path]:'---\ntype: unknown\nshelf: Rare\n---\n'},
  'two bindings':{...both,[path]:example[path].replace('type: book','types: [second,book]')},
  'extended null':{...example,[local]:type.replace('title: book.name','title: /book/label').replace('pages: book.length','pages: /book/pages'),[path]:'---\ntype: book\nbook: {label: valid, pages: null}\n---\n'},
  'lowercase percent':{...example,[local]:type.replace('title: book.name','title: /book/name').replace('pages: book.length','pages: /book/%20')},
  'bad config':{...example,[config]:'spec_version: "5.0.0"\n'},
}))add(label,files,[read,...richer,...richer.map(op=>({...op,promote:true,type:'book'})),create]);

// The compatibility fixture contains exactly the same JSON payload as
// the app's vendored provision. Verify fresh and upgraded field maps.
const fixture=name=>readFileSync('.reference/runtime/crates/core/tests/tasknotes_upgrade/'+name,'utf8');
const pack=name=>{const p=JSON.parse(fixture(name+'.json'));return {assets:{'pack.yaml':JSON.stringify(p.manifest),
  ...Object.fromEntries(p.resources.map(r=>[r.source,r.document]))},pack:'pack.yaml',installed_by:'dev.tasknotes.app'};};
function install(files,release){
  const input=pack(release);
  const a=plan(native,files,{...input,op:'assess_type_pack'}).results[0];
  assert.ok(a.applicable);
  const b=plan(native,files,{...input,op:'apply_type_pack',assessment_digest:a.assessment_digest});
  assert.ok(b.valid);
  return nextFiles(files,b);
}
const base={[config]:example[config]},stock=install(base,'rc20');
const plugin={[config]:fixture('mdbase.yaml'),'_types/task.md':fixture('task.md')};
for (const [key,doc] of Object.entries(stock))if(key.startsWith('_schemas/tasknotes/')||key==='_contracts/tasknotes.task/0.3.0-rc.6.md')plugin[key]=doc;
const notes='Tasks/Read.md';
for(const [name,snapshot,localNames] of [['published',base,false],['upgraded',plugin,true]]){
  const body=localNames?"date_created: '2026-06-01T08:00:00Z'\nstatus: legacy-1\ndate_due: '2026-07-13T11:00'":"dateCreated: '2026-06-01T08:00:00Z'\nstatus: open\ndue: '2026-07-13T11:00'";
  const files={...install(snapshot,'rc23'),[notes]:'---\ntags: [task]\ntitle: Read\n'+body+'\n---\n'};
  const get={op:'get_contract',path:notes,contract:'tasknotes.task',version:'0.3.0-rc.7'};
  const set={...get,op:'map_contract_write'};
  const operations=[get,{...get,type:'task'},{...get,version:'0.3.0-rc.6'},{...set,fields:{},unset:['due']},
    {...set,fields:{},unset:['dateCreated']},{...set,fields:{tags:[]}},{...set,fields:{date_due:'2026-09-03'}},
    {...set,fields:{title:'Read again',priority:'normal'}},{...set,fields:{status:'active'}},
    {...set,path:undefined,fields:{status:'open',dateCreated:'2026-07-13T10:34:00Z',title:'Review'}},
    ...['2025-10-06','2026-09-24T11:23','2026-10-02T00:00:00','2026-03-01T13:44:00-05:00',
      '2025-02-29','Monday',123,null,[],true].flatMap(v=>['due','scheduled','dateCreated','dateModified'].map(key=>({...set,fields:{[key]:v}})))];
  add('TaskNotes '+name,files,operations);
}

const differences=[],counts={reads:0,creates:0,updates:0,accepted:0,refused:0};
function comparable(row){
  if(row.valid)return row;
  const issues=(row.issues??[]).filter(x=>x.code!==row.error.code).map(({message,...semantic})=>semantic);
  return {valid:false,error:row.error,issues};
}
function check(label,op,actual,expected) {
  if(isDeepStrictEqual(actual,expected))return;
  differences.push({label,op,actual,expected});
}
for(const {label,...group} of groups) {
  const operations=group.operations.map(op=>({...op,fields_source:JSON.stringify(op.fields)}));
  const [{results:rust}]=rustBatch([{...group,operations}]);
  const a=native(group),b=wasm(group);
  assert.deepEqual(a.changes,{});
  assert.deepEqual(b.changes,{});
  for(const [i,op] of group.operations.entries()){
    counts[op.op==='get_contract'?'reads':op.path?'updates':'creates']++;
    counts[rust[i].valid?'accepted':'refused']++;
    check(label+' WASM',op,b.results[i],a.results[i]);
    check(label,op,comparable(a.results[i]),comparable(rust[i]));
  }
}
console.log('Contract records vs Rust',JSON.stringify(counts),'differences',differences.length);
if(differences.length) {
  writeFileSync('build/contract-differences.json',JSON.stringify(differences,null,2));
  const seen=new Set();
  for(const {label,op,actual,expected} of differences) {
    const code=r=>r.valid?'valid':(r.error?.reason??r.error?.code);
    const key=[label,code(actual),code(expected)].join(' ');
    if(!seen.has(key)&&seen.size<18)console.log(key,JSON.stringify(op.fields??'read').slice(0,42));
    seen.add(key);
  }
  process.exitCode=1;
}
