import {readFileSync, readdirSync} from 'node:fs';
import {request, compare} from './helper-compare.mjs';
import {groups,doc,def,base,entry,contractKey,typeKey} from './catalog-cases.mjs';

const cases = [], add = (name,input)=>cases.push(request(name,input));
const root='.reference/runtime/conformance/spec/examples/v0.3/tasknotes-migration/v0.3/';
const get=p=>readFileSync(root+p,'utf8');
const taskFiles = {'mdbase.yaml':get('mdbase.yaml'),'_types/task.md':get('_types/task.md'),
  '_contracts/tasknotes.task.md':get('_contracts/tasknotes.task.md')};
add('load_catalog',{resources:taskFiles});
add('implementation_digest',{contract:{source:taskFiles['_contracts/tasknotes.task.md']},type:{source:taskFiles['_types/task.md']}});
const corpus='.reference/helpers/runtime/packages/mdbase/test/corpus/';
for(const path of readdirSync(corpus).sort()) {
  if (path.endsWith('.md')) add('contract_digest',{path,source:readFileSync(corpus+path,'utf8')});
}
for(const {files} of groups) {
  add('load_catalog',{resources:files});
  if (contractKey in files && typeKey in files)
    add('implementation_digest',{contract:{path:contractKey,source:files[contractKey]},
      type:{path:typeKey,source:files[typeKey]},resources:files});
  else if(contractKey in files)
    add('contract_digest',{path:contractKey,source:files[contractKey],resources:files});
}
for (const input of [{},{frontmatter:{}},{source:''},{source:'---\n-\n---'},{source:'---\nkind: nope\n---'},
  {source:doc(def),frontmatter:{}},{frontmatter:def},{source:1,frontmatter:def},{frontmatter:{...def,version:'2.4.0+test'}},
  ...[null,'',{}, {dialect:'fail'},{dialect:'json-schema-2020-12',value:{type:'bogus'}},
    {dialect:'json-schema-2020-12',ref:'../missing.json'}].map(record_schema=>({frontmatter:{...def,record_schema}}))]) {
  add('contract_digest',input);
}
for (const input of [{},{contract:{}},{contract:{frontmatter:def}},{contract:{frontmatter:def},type:{frontmatter:base}},
  {contract:{frontmatter:def},type:{frontmatter:{...base,implements:[entry]}}}]) add('implementation_digest',input);
for(const resources of [[],{a:false},{b:'x',z:1},42,{},null]) {
  for (const name of ['contract_digest','load_catalog','implementation_digest','validate_record']) add(name,{resources});
}
for(const resources of [{},taskFiles,...['error','warn','off'].map(validation=>({
  'mdbase.yaml':'spec_version: 0.3.0\nsettings: {validation: '+validation+'}\n',[typeKey]:doc(base)}))]) {
  for (const path of ['a.md','TaskNotes/Tasks/note.md']) {
    for (const source of ['hello','---\nfoo: [\n---\n','---\n- a\n---\n','---\ntype: other\n',
      ...[2,'',null,[],['a',2],['book','book'],['task','BOOK','book','bad'],'missing','book','task','TASK'].flatMap(type=>
        [doc({type}),doc({type,title:1,due:'2025-02-29',count:1.5,status:'abc',dateCreated:'bad'}),doc({type,title:'OK',count:2})])]) {
      add('validate_record',{resources,path,source});
    }
  }
}
await compare('catalog',cases);
