// The package deals in explicit resource data. No directory captures, record
// writes or rebuilt plans participate in any comparison.
import {api,compare,request} from './helper-compare.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const id='dev.mdbase.reader', base='/settings/record_extensions';
const setup=(pairs=[],packs=[],app=id)=>({
  application_id:app,declaration_digest:hash(app),
  requirements:{configuration:pairs.map(([path,value],i)=>({id:'p-'+i,path,predicate:'contains',value}))},
  provisions:{configuration:pairs.map(([path,value],i)=>({requirement:'p-'+i,path,operation:'set_add',value})),type_packs:packs}
});
function type(name,mode='managed',target='_types/'+name+'.md'){
  const doc='---\nkind: mdbase.type\nname: '+name+'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n';
  const manifest='kind: mdbase.type-pack\nid: app.'+name+'\nversion: 1.0.0\nresources:\n  - kind: type\n    mode: '+mode+
    '\n    source: type.md\n    target: '+target+'\n    digest: '+hash(doc)+'\n';
  return {provision:{manifest,sources:{'type.md':doc}},options:{installed_by:id}};
}
const data=files=>Object.entries(files).map(([path,source])=>({path,source}));
const tests=[], empty=setup(), one=type('one'), two=type('two'), seed=type('seed','seed');
const clause=[[base,'base'],['/x-editor/folders','views']];
const config=setup(clause), full=setup(clause,[one,two,seed]);
const simple={'mdbase.yaml':'spec_version: "0.3.0"\n'};
function assess(input){tests.push(request('assess_collection_resources',input));}
function apply(input,expected_digest){tests.push(request('apply_collection_resources',{...input,expected_digest}));}
async function test(declaration,files={},replay=false){
  const input={resources:data(files),setup:declaration};
  assess(input);
  let review;
  try { review=await api.assessCollectionResources(input); }
  catch(error){if(error instanceof api.MdbaseError) return;throw error;}
  const d=review.assessment_digest;
  apply(input,d);
  if(!replay)return;
  apply({...input,resources:[...input.resources,{path:'_types/unrelated.md',source:'a concurrent edit'}]},d);
  apply({...input,setup:{...declaration,declaration_digest:hash('updated')}},d);
  if(!review.applicable)return;
  const {ops}=await api.applyCollectionResources({...input,expectedDigest:d});
  const next={...files};
  for(const op of ops){
    assert.equal(op.baseRevision,op.path in next?hash(next[op.path]):undefined);
    if(op.kind==='resource_put') {
      assert.equal(op.mustNotExist,!(op.path in next));
      next[op.path]=op.doc;
    }else delete next[op.path];
  }
  await test(declaration,next);
  return next;
}
for(const resources of [undefined,null,1,{},[null],[1],[{}],[{path:'t',source:1}],[{path:'t',source:'',x:0}],
    [{path:'x',source:''},{path:'x',source:'2'}],data({'../../x':'escape'}),data({['a'.repeat(4097)]:''}),
    data({'big':'x'.repeat(1048577)}),Array.from({length:4097},(_,i)=>({path:i+'.md',source:''}))])assess({setup:empty,resources});
for(const key of ['authority','files','expected_digest'])assess({setup:empty,resources:[],[key]:null});
for(const declaration of [null,{},1,[],{...empty,application_id:'bad'},{...empty,application_id:'x'.repeat(151)},
    {...empty,declaration_digest:hash('bad').slice(7)},{...config,adopt:{}},{...config,provisions:null},
    {...config,requirements:{configuration:1}},{...config,provisions:{configuration:[{}]}},
    {...empty,provisions:{type_packs:[]}},setup([],[one,one]),setup([],Array(17).fill(one))])await test(declaration);
for(const bad of [null,{},one.provision,{...one,unexpected:true},{provision:one.provision},
  ...[{},null,{...one.provision,extra:true},{...one.provision,manifest:'foo'}, {...one.provision,sources:{'x':null}}].map(provision=>({...one,provision})),
  ...[null,{},[],{installed_by:'dev.other'},...[{unknown:true},{allow_downgrade:1},{target_overrides:{foo:1}},
    {adopt:{foo:1}},{adopt:{foo:'x'}},{adopt:[]},{preserve_seed_targets:null},{preserve_seed_targets:['a','a']}].map(x=>({...one.options,...x}))].map(options=>({...one,options}))])await test(setup([],[bad]));
for(const expected of [undefined,null,'','bad',hash('stale')])apply({setup:empty,resources:[]},expected);

const seeded=await test(full,{},true);
assert.ok(seeded?.['mdbase.lock.yaml']);
for(const files of [{},simple,seeded,{'_types/one.md':'local'}, {'mdbase.provisions.yaml':'bad'}, {'mdbase.lock.yaml':'bad'},
  ...['','foo: [bad','spec_version: 0.3.0\nsettings: {record_extensions: bad}\n','spec_version: 0.3.0\nx-editor: false\n',
   'spec_version: 0.3.0\nsettings: {record_extensions: [md, base]}\n',
   "# retain\r\nspec_version: '0.3.0'\r\nsettings:\r\n  record_extensions: [md] # list\r\n"].map(source=>({'mdbase.yaml':source}))]){
  for(const decl of [empty,config,full,setup([],[seed]),setup([],[two,one])])await test(decl,files,true);
}
for(const ext of ['base','Base','md2','daily-log','yaml_file','.base','../md','_file',0,null])await test(setup([[base,ext]]));
for(let i=0;i<80;i++){
  const value=[true,false,null,12,'add','é',[-1,i],{abc:i}][i%8];
  const entries=[['/x-app/settings/items',value],['/x-views/name~1doc/'+(i%2?'keys~0':'tables'),'🍞']];
  await test(setup(entries,i%4===0?[one,two]:[]),i%5?simple:{'mdbase.yaml':'x-app: {settings: {items: wrong}}\n'},true);
}
for(const opt of [{target_overrides:{'_types/one.md':'_types/sub/one.md'}},{target_overrides:{'_types/one.md':'foo.md'}},
    {target_overrides:{'_types/one.md':'../unsafe'}},{adopt:{'_types/one.md':hash('local')}},{adopt:{'_types/one.md':hash('other')}},
    {preserve_seed_targets:['_types/one.md']}]){
  await test(setup(clause,[{...one,options:{...one.options,...opt}},two]),{'_types/one.md':'local'},true);
}
function nested(prov,app) {
  return {provision:{manifest:JSON.stringify(prov.manifest),
    sources:Object.fromEntries(prov.resources.map(r=>[r.source,r.document]))},options:{installed_by:app}};
}
const parse=path=>JSON.parse(readFileSync(path,'utf8'));
let files=simple;
for(const version of ['rc20','rc23']){
  const prov=parse('.reference/runtime/crates/core/tests/tasknotes_upgrade/'+version+'.json');
  const item=nested(prov,id);
  if(version==='rc23'){
    const dir='.reference/runtime/crates/core/tests/tasknotes_upgrade/';
    const {['mdbase.lock.yaml']:lock,['_types/task.md']:original,...without}=files;
    const decl=setup(clause,[item]);
    for(const doc of [original,readFileSync(dir+'task.md','utf8'),readFileSync(dir+'legacy-rc3.md','utf8')]){
      await test(decl,{...without,['_types/task.md']:doc});
    }
    await test(decl,{...without,'mdbase.lock.yaml':lock});
  }
  files=await test(setup(clause,[item]),files,true);
  assert.ok(files?.['_types/task.md']);
}
for(const file of process.argv.filter(x=>x.endsWith('.json'))){
  const a=parse(file), req=a.requirements.configuration??[], prov=a.provisions??{};
  const declaration={application_id:a.id,declaration_digest:hash(JSON.stringify(a)),requirements:{configuration:req},
    provisions:{configuration:prov.configuration??[],type_packs:(prov.type_packs??[]).map(p=>nested(p,a.id))}};
  const installed=await test(declaration,simple,true);
  assert.ok(installed,a.id);
}
await compare('setup',tests);
