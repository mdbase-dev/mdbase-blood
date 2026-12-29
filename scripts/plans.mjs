// Typed edits with preflight, accepted history and replay of a local change
// over a changed head. See compare-plans.mjs for the native + WASM runs.
import {readFileSync} from 'node:fs';
import {comparison,hash,config,empty,mutate,head,submit,recover,stages} from './compare-plans.mjs';
const {add,compare,finish}=comparison('plans');
const create=(id,path,props={})=>({op:'create',id,path,...props});
const update=(id,props={})=>({op:'update',id,...props});
const rename=(id,from,to,props={})=>({op:'rename',id,from,to,...props});
const del=(id,props={})=>({op:'delete',id,...props});
const path='Log.md';
const body='line\n🌵\nthird\n';
const text='---\n# preserve\ntitle: Log # keep\nn: 1\ninfo: {a: 3, b: 4}\ntags: [red, blue]\n---\n'+body;
const state={files:{...config,[path]:text,'Inbox.md':'---\nref: "[[Log]]"\n---\n[Here](Log.md) and [[Log#here|Entry]].\n','Old.md':'[[Log]]'},ids:{n:path,i:'Inbox.md',o:'Old.md'}};
const gone={files:{...config,'Log.md':'newer'},ids:{k:path},tombstones:{n:{path,document:text}}};
const type=readFileSync('examples/tasks/_types/task.md','utf8');
const policy={files:{...config,'_types/task.md':type},ids:{}};
const tasks={...policy,files:{...policy.files,'Task.md':'---\ntype: task\ntitle: Alpha\nstatus: open\n---\n'},ids:{n:'Task.md'}};
const stale={if_revision:hash('another')},current={if_revision:hash(text)};
const clash=update('n',{patch:{title:'Branch'},base:[{key:'title',observed:'Common'}]});
const draft={type:'task',title:'Beta',status:'done'};
const edits=[{start:5,end:6,insert:'🏕'}];
const obsolete='first\n🌵\nthird\n';
for(const flags of stages){
  const m=o=>mutate(o,flags);
  for(const [label,op] of [
    ['empty',update('n')],['name collision',create('b',path)],['existing',create('n','Else.md')],
    ['missing',update('new',{patch:{x:3}})],['missing',rename('m',path,'New.md')],['missing',del('m')],
    ['new',create('b','B.md')],['raw',create('b','B.md',{document:text})],
    ['new fields',create('b','B.md',{frontmatter:{x:'é',tags:['🌵']},body})],
    ['auto',create('b',undefined,{frontmatter:{title:'N'}})],
    ['bad type',create('b','B.md',{type:'other'})],
    ['bad path',create('b','b.txt')],['bad path',rename('n',path,'x.txt')],
    ['unknown',create('z','X.md',{frontmatter:{type:'ghost'}})],
    ['stale move',rename('n','Other.md','New.md')],['rename collision',rename('n',path,'Old.md')],
    ['rename same',rename('n',path,path)],['rename suffix',rename('n',path,'LOG.md',{update_refs:true})],
    ['field conflict',clash],['stale equal',update('n',{patch:{n:1},base:[{key:'n',observed:0}]})],
    ['unset',update('n',{unset:['info.a','n']})],['nested',update('n',{unset:['info.a'],base:[{key:'info',observed:{a:1,b:2}}]})],
    ['list',update('n',{add:{tags:['blue','green','red']},remove:{tags:['purple']}})],
    ['list',update('n',{add:{title:['red']}})],['list',update('n',{remove:{tags:['red','blue']}})],
    ['invalid edit',update('n',{patch:{n:2},unset:['n']})],['invalid edit',update('n',{add:{tags:['red']},remove:{tags:['red']}})],
    ['invalid edit',update('n',{base:[{key:'no'}]})],['invalid edit',update('n',{body_edits:edits})],
    ['invalid edit',update('n',{body:'replaced',body_base:hash('x'),body_base_text:body})],
    ['observed',update('n',{patch:{title:'Branch',nil:null},base:[{key:'title',observed:'Log'},{key:'nil'}]})],
    ['body',update('n',{body:'plain'})],['body',update('n',{body_base:hash(body),body_edits:edits})],
    ['past edits',update('n',{body_base:hash(obsolete),body_base_text:obsolete,body_edits:[{start:8,end:9,insert:'Z'}]})],
    ['unavailable',update('n',{body_base:hash('missing'),body:'plain'})],
    ['conflict',update('n',{body_base:hash(obsolete),body_base_text:obsolete,body:'plain'})],
    ['range',update('n',{body_base:hash(body),body_edits:[{start:33,end:36,insert:''}]})],
    ['base delete',del('n',{base_revision:hash('other')})],
    ['duplicate id',[update('n'),del('n')]],['duplicate path',[create('a','A.md'),create('b','a.md')]]
  ]) add(label,state,m(op));
  for(const guard of [{},current,stale]) {
    for(const update_refs of [true,false]){
      add('move',state,m(rename('n',path,'Notes/New.md',{update_refs,...guard})));
      add('move twice',state,m(rename('n',path,'Notes/New.md',{update_refs,...guard})),
        m(rename('n','Notes/New.md','End.md',{update_refs:true})));
    }
    add('delete',state,m(del('n',guard)));
    add('patch',state,m(update('n',{patch:{title:'Branch'},...guard})));
    for(const require_live of [true,false]) add('restore',gone,m(update('n',{require_live,patch:{title:'From tombstone'},...guard})));
  }
  for(const stage of ['off','warn','error']) {
    const run=o=>mutate(o,{...flags,validation:stage});
    for(const fields of [draft,{...draft,title:'Alpha'},{...draft,priority:6},{type:'task'},{title:'X',status:'open'}]) {
      add('typed create',tasks,run(create('k','Second.md',{frontmatter:fields})));
      add('chosen type',tasks,run(create('k','Second.md',{type:'task',frontmatter:fields})));
      add('typed update',tasks,run(update('n',{patch:fields})));
    }
  }
  add('sequence',empty,m(create('n',path,{document:text})),m(update('n',{unset:['n'],patch:{title:'ok'}})),
    m(rename('n',path,'Now.md')),m(del('n')),m(create('n2','Now.md')),m(update('n',{body:'restored'})));
  add('batch',state,m([rename('n',path,'Fresh.md',{update_refs:true}),update('i',{patch:{ref:'new'}}),del('o'),create('q','Another.md')]));
  add('reject conflict',state,mutate(clash,{...flags,conflict_mode:'reject'}));
}
compare();
const template=type.replace('collection:\n','collection:\n  path:\n    pattern: "Tasks/{title}.md"\n    fields: [title]\n');
const generated=type.replace('      created: {now: true}',
  '      created: {now: true}\n      uuid: {uuid: true}\n      ulid: {ulid: true}\n      today: {today: true}');
const start='Tasks/Alpha.md',end='Tasks/Beta.md';
const stored='---\ntype: task\nstatus: open\n---\nCafé [[Alpha]]\n';
const fixed={files:{...config,'_types/task.md':template,[start]:stored,'Tasks/Old.md':stored.replace('[[Alpha]]',''),
  'Diary.md':'---\nnext: "[[Alpha]]"\n---\n[[Alpha]] [[Tasks/Alpha.md]] [a](Tasks/Alpha.md)\n'},ids:{n:start,o:'Tasks/Old.md',d:'Diary.md'}};
const auto={files:{...config,'_types/task.md':generated},ids:{}};
const malformed=['---\ninvalid: [\n---\ndoc','---\n- list\n---\ndoc','---\na: x\na: 3\n---\nend','---\nfoo: bar\n'];
const yaml={files:{'mdbase.yaml':config['mdbase.yaml']+'  record_extensions: [md, base]\n','x.base':'title: Today\nn: 3\n'},ids:{n:'x.base'}};
for(const flags of stages) {
  const m=o=>mutate(o,flags);
  const patch=(title,opts={})=>update('n',{patch:{title},...opts});
  for(const base of ['Alpha','Other',undefined]) for(const update_refs of [true,false,undefined]) {
    const opts={base:base?[{key:'title',observed:base}]:[],update_refs};
    for (const target of ['Alpha','Beta','Old','Bad/Value','']) add('path assignment',fixed,m(patch(target,opts)));
  }
  for(const op of [
    update('n',{unset:['title']}),update('n',{patch:{title:null}}),update('n',{patch:{status:'done'}}),
    update('n',{body:'New'}),rename('n',start,end,{update_refs:true}),rename('n',start,'Outside.md'),
    rename('n',start,'Tasks/Old.md'),create('x',undefined,{frontmatter:draft}),create('x',undefined,{frontmatter:{...draft,title:'Old'}}),
    create('x','Tasks/Now.md',{frontmatter:draft}),create('x','Outside.md',{frontmatter:draft}),
    create('x',end,{document:stored}),create('x',start,{document:stored}),create('x',end,{frontmatter:{type:'task',status:'open'}})
  ])add('path policies',fixed,m(op));
  for (const op of [
    update('n',{patch:{n:8}}),update('n',{body:'body'}),create('x','add.base',{frontmatter:{x:4},body:'a'}),
    create('x','add.base',{frontmatter:{x:4}}),rename('n','x.base','x.md'),rename('n','x.base','Y.base'),
  ]) add('yaml',yaml,m(op));
  const batch=Array.from({length:3},(_,i)=>create('n'+i,'Task '+i+'.md',{frontmatter:{...draft,title:'entry '+i}}));
  add('generated',auto,m(batch),m(batch.map(o=>update(o.id,{patch:{status:'open'}}))));
  for(const document of malformed){
    const state={files:{...config,'x.md':document},ids:{n:'x.md'}};
    add('bad document',state,m(create('x','other.md',{document})));
    for(const op of [update('n',{patch:{n:1}}),update('n',{body:'more'}),update('n'),rename('n','x.md','T.md')])
      add('bad update',state,m(op));
  }
  const file='Log.md';
  for(const op of [
    update('n',{unset:['/info/a']}),update('n',{unset:['/tags/1']}),update('n',{unset:['tags[0]']}),
    update('n',{patch:{'bad.name':1,'with space':true}}),update('n',{add:{'/tags':['blue']}}),
    update('n',{add:{'info.a':['x']}}),update('n',{unset:['n','n']}),update('n',{patch:{x:1},base:[{key:'x'},{key:'x',observed:1}]}),
    update('n',{patch:{tags:['other']},add:{tags:['yellow']}}),update('n',{add:{info:['x']}}),
    update('n',{add:{tags:['red','red']}}),update('n',{unset:['info.a'],remove:{info:[true]}}),
    update('n',{body_base:hash(body),body_edits:[{start:1,end:2,insert:''},{start:2,end:2,insert:'A'}]}),
    update('n',{body_base:hash(body),body_edits:[{start:1,end:1,insert:''},{start:1,end:1,insert:'A'}]}),
    update('n',{body_base:hash(body),body_edits:[{start:6,end:1,insert:'x'}]}),
    update('n',{body_base:hash(body),body_edits:[{start:1,end:5,insert:'a'},{start:2,end:3,insert:'b'}]}),
    create('t','In.md',{document:'new',body:'extra'}),create('t','../x.md'),create('t','X//y.md'),
    create('t','mdbase.yaml'),create('t','_types/new.md'),create('t','.hidden.md'),create('t','x.md',{body:'---\nhello\n---'}),
    rename('n',file,'_types/new.md'),rename('n',file,'note.md',{update_refs:true})
  ])add('edge guard',state,m(op));
  add('second hand',state,m(del('n')),m(create('r',path,{document:'reused'})),m(update('n',{patch:{n:42}})));
  add('missing record',gone,m(del('n')));
  add('missing record',gone,m(rename('n',path,'X.md')));
  add('missing record',gone,m(create('n','Else.md')));
  add('external source',state,mutate(del('n'),{...flags,source:'external'}));
}
compare();
// Explicit document saves exercise both the editor and external-source
// branches while carrying a full version through the same receipt shape.
const badtext='---\ninvalid: [\n---\ndoc';
const version=(path,document)=>({path,document});
const save=(id,base,value,extra={})=>({op:'document',id,base,new:value,...extra});
const prior=version(path,text), earliest=version(path,text.replace('title: Log','title: Before'));
const moved=version('Else.md',text);
for(const stage of stages)for(const source of ['api','external']) {
  const m=(op,extra={})=>mutate(op,{...stage,source,...extra});
  for (const [label,seed,base,value] of [
    ['document create',empty,null,prior],['document create',empty,null,version(path,badtext)],
    ['document collision',state,prior,version('Old.md',text)],['document collision',state,prior,moved],
    ['document missing',empty,prior,version('N.md','back')],['document restore',gone,prior,moved],
    ['document restore',gone,prior,prior],['document restore',gone,null,prior],['document restore',gone,null,moved],
    ['document delete',state,prior,null],['document delete',state,earliest,null],['document delete',gone,prior,null],
    ['document move',state,version('Before.md',text),moved],
    ['document move',state,moved,version('Else.md','x')],
    ['document body',state,version(path,'a\nb\nc\n'),version(path,'a\nB\nc\n')],
    ['document body',state,version(path,text.replace('line\n','old\n')),version(path,text.replace('line\n','new\n'))],
    ['document field',state,earliest,version(path,text.replace('title: Log','title: Local'))],
    ['document invalid',state,prior,version(path,badtext)],['document replace',state,null,version(path,'new')],
    ['document task',tasks,null,version('Task.md',tasks.files['Task.md'].replace('open','done'))],
    ['document task',tasks,null,version('Task.md',tasks.files['Task.md'].replace('open','closed'))],
    ['document task',tasks,null,version('Task.md',tasks.files['Task.md'])],
    ['document gen',auto,null,version('New.md',tasks.files['Task.md'])],
    ['document stored',fixed,version(start,stored),version(end,stored)],
    ['document stored',fixed,version(start,stored),version(start,stored.replace('type: task','type: task\ntitle: Beta'))],
    ['document stored',fixed,version('Tasks/Right.md',stored),version(end,stored.replace('type: task','type: task\ntitle: O/th'))],
    ['document stored',fixed,version(start,stored),version(start,stored.replace('type: task','type: task\ntitle: O/th'))],
    ['document stored',fixed,version(start,stored),version('Other.md',stored)],
    ['document stored',fixed,null,version('Tasks/Old.md',stored)],
    ['document yaml',yaml,null,version('x.base','a: true\n')]
  ]){
    add(label,seed,m(save('n',base,value)));
    add(label,seed,m(save('n',base,value,stale)));
    if(source==='api')add(label+' reject',seed,m(save('n',base,value),{conflict_mode:'reject'}));
  }
  add('document mixed',empty,m(save('n',null,prior)),m(save('n',prior,moved)),m(save('n',moved,null)),
     m(save('n',moved,version('Return.md',text+'salut'))));
}
compare();
// Mutations submitted from old snapshots cross file/record boundaries.
// Exercise updates and renames of link targets before later operations.
let entropy=0x2eefab3;
const random=n=>Math.floor((entropy=(Math.imul(entropy,1664525)+1013904223)>>>0)*n/2**32);
const pick=xs=>xs[random(xs.length)];
const photo={kind:'attachment_v1',revision:hash('rgb'),size:3,collection:'52876130-c113-47c5-84b1-784fcd575a75',key_epoch:1,
  attachment_id:'1'.repeat(64),manifest_hash:hash('manifest')};
const original='📷 ![map](Photos/Hill.png) [[Log]]\n';
const origin={files:{...state.files,'Map.md':original},ids:{...state.ids,r:'Map.md'},objects:{p:{kind:'ordinary',path:'Photos/Hill.png',content:photo}}};
const samples=['new','original',body,text,'','---\nscore: 12\nfield: null\ntags: [red, green]\n---\nend\n',badtext];
for(let i=0;i<512;i++){
  const ops=[];
  for(let j=0;j<6;j++){
    const id=pick(['n','n','n','i','o','r','z']);
    const from=origin.ids[id]??'New.md';
    const current=origin.files[from]??'';
    const to=pick(['Fresh.md','Ω.md','Log.md','Notes/Index.md','Map.md','New.md','Old.md','log.md']);
    const tag=pick(['red','blue','Creek','Y','present']);
    const update_refs=random(3)!==0,stage=i%4===0?recover:pick([head,submit,recover,recover]);
    const observed=pick(['Log',null,undefined,'done','Gone']);
    const doc=version(from,current);
    const options=random(10)===0?stale:{};
    const maybeSource=random(3)===0?{source:'external'}:{};
    const next=pick(samples);
    const chosen=pick([
      [update(id,{patch:{title:tag},base:[{key:'title',observed}],...options})],
      [update(id,{unset:['n','info.b'],add:{tags:[tag]},...options})],
      [update(id,{remove:{tags:[tag]},...options})],
      [update(id,{body:next,body_base:hash(body),body_base_text:body,...options})],
      [save(id,doc,version(to,next),options),maybeSource],
      [save(id,doc,null,options),maybeSource],
      [save(id,null,version(to,next),options),maybeSource],
      [create(id,to,{document:pick([text,body,''])})],
      [rename(id,from,from===to?'Else.md':to,{update_refs,...options})],
      [rename(id,from,from===to?'Plans.md':to,{update_refs:true})],
      [del(id,options)],
      [del(id,{base_revision:hash(current),...options})],
      [{op:'file_move',id:'p',from:'Photos/Hill.png',to:'Photos/Valley.png',update_refs},maybeSource],
      [{op:'file_delete',id:'p'},maybeSource],
      [{op:'file_attach',id:'p',path:'Photos/Hill.png',content:photo},maybeSource]
    ]);
    ops.push(mutate(chosen[0],{...stage,...chosen[1],clock_ms:1767225600000+j*1000}));
  }
  add('mixed',origin,...ops);
  if(i%128===127)compare();
}
await finish();
