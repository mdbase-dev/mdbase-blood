// The staged registry classifies resource paths for the complete mutation.
// The active catalog decides each interleaved application edit in order.
import {readFileSync} from 'node:fs';
import {comparison,hash,config,empty,mutate,stages} from './compare-plans.mjs';
const {add,compare,finish}=comparison('resource-history');
const name='mdbase.yaml', original=config[name];
const types='_types/task.md';
const task=readFileSync('examples/tasks/_types/task.md','utf8');
const loose=task.replace('      status: {enum: [open, done]}','      status: {type: string}');
const cfg=original+'  types_folder: catalogue\n';
const stored={files:{...config,[types]:task},ids:{}};
const invalid='---\nno: task\n---\n';
const put=(path,document,extra={})=>({op:'resource_put',path,document,...extra});
const del=(path,extra={})=>({op:'resource_delete',path,...extra});
const create=(id,status='open')=>({op:'create',path:id+'.md',id,type:'task',frontmatter:{title:id,status}});
const update=id=>({op:'update',id,patch:{status:'done'}});
const shape='{"type":"object","properties":{"title":{"type":"string"}}}';
const schema='schemas/item.json',ref='../'+schema;
const contract='_contracts/item.md';
const def='---\nkind: mdbase.contract\ncontract_type: record\nid: example.item\nversion: 1.0.0\n'+
    'record_schema:\n  dialect: json-schema-2020-12\n  ref: '+JSON.stringify(ref)+'\n---\n';
const external=task.slice(0,task.indexOf('  value:'))+'  ref: '+JSON.stringify(ref)+'\n---\n';
const lock='mdbase.lock.yaml';
const receipt=JSON.stringify({kind:'mdbase.type-pack-lock',lock_version:1,packs:[
  {id:'demo.pack',version:'1.0.0',digest:hash('pack'),installed_by:'demo.app',resources:[
    {kind:'schema',mode:'managed',source:'schema.json',target:schema,digest:hash(shape)}]}
]});
const schemaPut=put(schema,shape),defPut=put(contract,def),lockPut=put(lock,receipt);
const contractState={files:{...config,[contract]:def,[schema]:shape},ids:{}};
const broken={files:{...config,'_types/bad.md':invalid},ids:{}};
const obsolete={files:{[name]:'bad'},ids:{}};
const seeded={files:{...config,[types]:task,'First.md':'---\ntype: task\ntitle: First\nstatus: open\n---\n'},ids:{first:'First.md'}};
const stale={base_revision:hash('obsolete')},current={base_revision:hash(task)},absent={must_not_exist:true};
for (const stage of stages) {
  const m=op=>mutate(op,stage);
  for (const options of [{},stale,current,absent,{...stale,...absent}]) {
    for(const source of [task,loose,invalid,'']) {
      for(const state of [stored,empty,broken]){
        add('type put',state,m(put(types,source,options)));
        add('type next',state,m(put(types,source,options)),m(create('one')));
        add('type batch',state,m([put(types,source,options),create('one')]));
      }
    }
    if(!options.must_not_exist)for(const state of [stored,empty,broken]){
      add('type delete',state,m(del(types,options)));
      add('type delete next',state,m(del(types,options)),m(create('one')));
      add('type delete batch',state,m([del(types,options),create('one')]));
    }
  }
  for(const state of [empty,stored,broken,obsolete]){
    for(const ops of [
      [put(name,original)], [put(name,'bad')], [del(name)], [put(name,cfg),put('catalogue/another.md',task)],
      [put('catalogue/another.md',task),put(name,cfg)], [put(name,cfg),del(types),put('catalogue/another.md',task)],
      [put(name,cfg),create('between'),put('catalogue/task.md',task),create('after')],
      [put('catalogue/task.md',task),create('between'),put(name,cfg),create('after')],
      [put(name,'bad'),create('broken'),put(types,loose)],
      [put(name,original),create('after')],[create('before'),put(name,original)],
      [put('_types/aux.txt','entry')],[put('_types/dupe.md',task),put('_types/other.md',loose)],
      [put(types,invalid),put(name,original)],[put(name,original),put(types,invalid)],
      [put(types,loose),create('loose','in progress')],[create('strict','in progress'),put(types,loose)],
      [put(types,task),put('_types/TASK.md',task)],[del(types),put(types,task)],
      [put('a.md','clobber')],[put('Thing.txt','doc')],[del('absent.txt')],
      [put('mdbase.provisions.yaml','draft')],[put(lock,receipt)],
    ]) add('registry',state,m(ops));
  }
  for(const state of [empty,contractState,{files:{...config,[schema]:shape,[lock]:receipt},ids:{}}]){
    for (const ops of [
      [schemaPut],[schemaPut,defPut],[defPut,schemaPut],[lockPut,schemaPut],[schemaPut,lockPut],
      [put(types,external),schemaPut,defPut,create('new')],[put(types,external),schemaPut],[defPut],
      [del(schema),del(contract)],[del(contract),del(schema)],[del(lock),del(schema)],[put(schema,'bad')],
      [put(contract,'bad'),put(schema,'false')],[put(schema,'[]'),put(types,external),create('new')],
      [defPut,put(schema,'not json')],[put(types,external),put(schema,'bad'),del(types)]
    ]) add('schema changes',state,m(ops));
  }
  for(const n of [1,2,8,9,16]){
    const pairs=Array.from({length:n},(_,i)=>[put('_types/'+i+'.txt','test'),create('k'+i)]);
    const contiguous=[...pairs.map(r=>r[0]),...pairs.map(r=>r[1])];
    add('resource groups',stored,m(pairs.flat()));
    add('resource contiguous',stored,m(contiguous));
    add('resource groups mixed',stored,m(pairs.flat().reverse()));
  }
  add('typed',empty,m([put(types,task),create('first')]),m([put(types,loose),update('first')]));
  add('before and after',stored,m([create('first'),put(types,loose),create('second','busy')]),m([update('second'),del(types)]));
  add('switch',seeded,m([put(name,cfg),put('catalogue/task.md',loose),del(types)]),m([update('first')]));
  add('config repair',stored,m(put(name,'bad')),m(put(name,original)),m(create('after')));
  add('repair and create',obsolete,m(put(name,original)),m([put(types,task),create('n')]));
  add('external request',stored,mutate(put(types,loose),{...stage,source:'external'}));
  // Reopen an intermediate state in which the old definition would
  // otherwise become a Markdown note just by rescanning the path.
  add('retained resource',stored,m(put(name,cfg)),m(put(name,original)),m(create('task')));
  add('retired type',stored,m(put(name,cfg)),m(put('catalogue/task.md',task)));
  add('retained asset',stored,m(put('_types/aux.txt','info')),m(put(name,original)));
  const configBases=original+'  record_extensions: [md, base]\n';
  const views={files:{[name]:configBases,'K.base':'views: []\n'},ids:{view:'K.base'}};
  const untyped={files:{...config,'Existing.base':'views: []\n'},ids:{}};
  add('add extension',untyped,m(put(name,configBases)),m(put(name,original)));
  add('drop extension',views,m(put(name,original)),m(put(name,configBases)));
  add('deleted role',views,m({op:'delete',id:'view'}),m(put(name,original)),m(put(name,configBases)));
  add('resource over record',seeded,m(put(name,original+'  types_folder: _types\n')),m(del(types)));
  const notes={files:{...config,'catalogue/item.md':'a document'},ids:{note:'catalogue/item.md'}};
  add('definition folder over note',notes,m(put(name,cfg)),m(put(name,original)));
  add('definition folder over note',notes,m(put(name,cfg)),m(put('catalogue/else.md',task)));
  for(const k of ['.mdbase/own','/abs','_types//x.txt','_types/../x.txt','_types/./a.txt','_types/x\\bad',
    '_types/a\u0001.txt','_types/CON.md.txt','_types/a:b.txt','_types/'+'X'.repeat(257),'_types/'+'Y'.repeat(1025)])
    add('key rules',empty,m(put(k,'text')));
  compare();
}
await finish();
