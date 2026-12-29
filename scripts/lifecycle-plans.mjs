import {config,comparison,mutate,stages} from './compare-plans.mjs';

// A local submission may be replayed after a schema/guard has changed.
// The planner needs to keep acknowledged edits while reporting the new issue.
const {add,compare,finish}=comparison('lifecycle-plans');
const descriptor=(name,actions,membership='')=>'---\nkind: mdbase.type\nversion: 1\nname: '+name+'\n'+membership+
 'schema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n'+
 'lifecycle:\n  on_create: '+JSON.stringify(actions)+'\n  on_update: '+JSON.stringify(actions)+'\n---\n';
const act=(key,value,guard)=>({set:{[key]:value},...(guard?{if:guard}:{})});
const now={now:true},today={today:true},uuid={uuid:true},ulid={ulid:true};
const literal=value=>({literal:value});
const fields={type:'task',title:'Réunión Café',status:'active',tags:['a','b'],items:[{done:false}],n:2};
const source='---\ntype: task\ntitle: Réunión Café\nstatus: active\ntags: [a, b]\nitems: [{done: false}]\nn: 2\n---\nBody.\n';
const created={op:'create',id:'new',path:'New.md',frontmatter:fields};
const edited={op:'update',id:'n',patch:{status:'done'}};
const saved={op:'document',id:'n',new:{path:'Log.md',document:source.replace('active','done')}};
const doc={op:'document',id:'new',new:{path:'New.md',document:source}};
const overlay='match:\n  where:\n    status: active\n';
const build=(actions,extra={})=>({files:{...config,'_types/task.md':descriptor('task',actions),'Log.md':source,...extra},ids:{n:'Log.md'}});
const actions=[
 ['clock',{set:{opened:today,stamp:now,uid:uuid,sort:ulid}}],
 ['same snapshot',{set:{title:literal('changed'),slug:{slugify:'title'},old:{copy:'title'}}}],
 ['copy missing',{set:{status:{copy:'unknown'},tags:{slugify:'unknown'},n:{copy:'n'}}}],
 ['closure',[act('meta.state',literal('first')),act('status',{copy:'meta.state'})]],
 ['assign nested',act('n.k',literal(3))],['assign nested',act('/items/0/done',literal(true))],
 ['assign nested',act('/tags/3',literal('bad'))],['assign nested',act('/items/0',{copy:'missing'})],
 ['assign nested',act('/items/1/done',literal(true))],['assign nested',act('tags.field',{copy:'nope'})],
 ['lose membership',act('type',literal('other'))],['lose membership',act('type',{copy:'absent'})],
 ['lifecycle ordered',[act('uid',uuid),act('n.child',uuid)]],
 ['guard',act('g',literal(true),'old.status == "active" && record.status == "done"')],
 ['guard',act('g',literal(true),'file.path == "Log.md" && (operation.today == "2026-01-01")')],
 ['guard',act('g',literal(true),'has(old.status) ? old.status == "active" : !has(record.missing)')],
 ['guard',act('g',literal(true),'1 / 0 == 1')],['guard',act('g',literal(true),'record.missing == 1')],
 ['guard',act('g',literal(true),'record')],['guard',act('g',literal(true),'false')],
 ['guard',act('g',literal(true),'raw.status == "active"')],
 ['guard',act('g',literal(true),'operation.now == "2026-01-01T00:00:00.000Z"')],
 ['guard',act('g',literal(true),'record.title.startsWith("Ré")')],
 ['guard',act('g',literal(true),'record.title.contains("Café") ? true : false')],
 ['multitype',act('status',literal('done')), {['_types/also.md']:descriptor('also',act('status',literal('else')),overlay)}],
 ['multitype',act('unique',uuid), {['_types/also.md']:descriptor('also',act('unique',uuid),overlay)}],
 ['multitype',act('status',literal('done')), {['_types/also.md']:descriptor('also',act('other',literal(1)),overlay)}],
 ['multitype',act('status',literal('active')), {['_types/also.md']:descriptor('also',act('other',literal(1)),overlay)}],
];
for(const stage of stages) {
  for(const [label,action,extra] of actions){
    const state=build(action,extra);
    for(const op of [created,edited,saved,doc,[created,edited]])add(label,state,mutate(op,stage));
    add('twice '+label,state,mutate(created,stage),mutate(edited,stage));
  }
  const both={type:['task','also']};
  for(const [label,a,b] of [
    ['same actions',act('x',uuid),act('x',uuid)],
    ['duplicate guard',act('x',uuid,'true'),act('x',uuid,'false')],
    ['different provider',act('x',uuid),act('x',ulid)],
    ['overlap',{set:{q:uuid,g:uuid}},{set:{q:uuid,f:uuid}}],
    ['different actions',act('q',literal('abc')),act('x',{copy:'q'})],
    ['swap',act('type',literal(['also','task'])),act('x',literal(3))],
    ['same type twice',[act('n',literal(1)),act('n',literal(2))],act('n',literal(1))],
    ['invalid action',[act('x',uuid),act('n.invalid',uuid)],act('x',uuid)]
  ]) {
    const state=build(a,{'_types/also.md':descriptor('also',b),'Log.md':source.replace('type: task','type: [task, also]')});
    const create={...created,frontmatter:{...fields,...both}};
    const doc={...saved,new:{...saved.new,document:saved.new.document.replace('type: task','type: [task, also]')}};
    for(const op of [create,edited,doc,[create,edited]])add(label,state,mutate(op,stage));
    add(label,state,mutate(create,stage),mutate(edited,stage));
  }
  const state=build(actions[0][1]);
  for (const timezone of ['UTC','Australia/Melbourne','America/Los_Angeles']) {
    for (const clock_ms of [0,-1001,1767225600123,1710064800000,253402300799999]){
      add('wall clock',state,mutate([created,edited],{...stage,timezone,clock_ms,local_date:'2007-06-05',seed:'ff'.repeat(32)}));
    }
  }
  compare();
}
await finish();
