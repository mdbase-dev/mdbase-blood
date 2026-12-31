// Fixture IDs are small byte values. The Rust adapter uses [value; 16] as
// the test UUID, Blood gets the decimal spelling. Both see the same bytes,
// clocks, ordering and guards. No request mentions its expected result.
const cases=[];
const sync=(device=1,extra={})=>({device,sync:20,...extra});
const restart=(device=1)=>({device,restart:true});
const read=(device=1,keys=[10,11,12],ids=[1,2,3])=>({device,read:ids,keys});
const send=(device,key,ops,options={})=>({device,key,ops:[ops].flat(),...options});
const create=(id,path,document)=>({op:'create',id,path,document});
const edit=(fields,id=1)=>({op:'update',id,...fields});
const drop=(guard={},id=1)=>({op:'delete',id,...guard});
const rename=(from,to,id=1)=>({op:'rename',id,from,to});
const snapshot=(path,document)=>({path,document});
const doc=(base,next,id=1)=>({op:'document',id,base,new:next});
const add=(name,steps,devices=2)=>cases.push({name,steps,devices});
const old='original\n',file='entry.md';
const a=create(1,file,old);
const init=[send(1,10,a),sync(),sync(2)];
const end=[sync(1),sync(2),sync(1),read(1),read(2)];
for(const [requireLive,deleted] of [[true,true],[false,true],[true,false]]) {
  add('update replay '+requireLive+' '+deleted,[...init,
    send(1,11,{...edit({guard:old,body_base:old,body:'edited\n'}),op:requireLive?'update_live':'update'},{reject:true}),
    ...(deleted?[send(2,12,drop({seen:old})),sync(2)]:[]),
    read(1),restart(1),read(1),...end]);
}
add('offline capture',[send(1,10,a),read(),read(2),restart(),read(),...end]);
add('lost reply',[send(1,10,a),sync(1,{lose_append:'disconnect'}),restart(),sync(1,{advance:5000}),...end]);
add('retry by mutation ID',[send(1,10,a),send(1,10,a),read(),restart(),send(1,10,a),sync(),send(1,10,a),...end]);
add('same path',[send(1,10,a),send(2,11,create(2,file,'peer\n')),read(2),...end]);
add('folded path',[send(1,10,a),send(2,11,create(2,'Entry.MD','peer\n')),read(2),...end]);
add('depends on refused create',[send(1,10,a),send(2,11,create(2,file,'peer\n')),send(2,12,edit({body:'new\n'},2)),read(2),...end]);
add('whole batch rejected',[send(1,10,a),send(2,11,[create(2,'b.md','b'),create(3,file,'peer\n')]),read(2),...end]);
add('known rejection',[...init,send(1,11,[create(2,'b.md','b'),create(3,file,'duplicate')]),restart(),send(1,11,a),...end]);
add('dependent queue',[send(2,10,a),send(2,11,rename(file,'renamed.md')),send(2,12,edit({patch:{title:'New'}})),read(2),restart(2),read(2),...end]);
add('simultaneous creates at disjoint paths',[send(1,10,a),send(2,11,create(2,'b.md','peer')),read(),read(2),...end]);
const text='---\ntitle: Walk\ntags: [one, two]\n---\nFirst\nMiddle\nLast\n';
const body='First\nMiddle\nLast\n';
const base=snapshot(file,text);
const writing=(newText,external=false)=>[doc(base,snapshot(file,newText)),{external}];
const edits=[
  ['first',edit({body_base:body,body:body.replace('First','Start')})],
  ['last',edit({body_base:body,body:body.replace('Last','Finish')})],
  ['title',edit({patch:{title:'Route'}})],
  ['cas',edit({patch:{title:'Ridge'},guard:text})],
  ['list',edit({add:{tags:['three']},remove:{tags:['one']}})],
  ['move',rename(file,'Trips/Blue.md')],
  ['elsewhere',rename(file,'Green.md')],
  ['delete',drop({seen:text})],
  ['guarded delete',drop({guard:text})],
  ['remove field',edit({unset:['title']})],
  ['live',{...edit({patch:{rating:5}}),op:'update_live'}],
  ['new identity',create(3,'Trips/Blue.md','Blue\n')],
  ['document',...writing(text.replace('First','New').replace('Walk','Trail'))],
  ['outside',...writing(text.replace('Last','End').replace('Walk','Hill'),true)],
  ['link',edit({body:'[[entry]]\n[[Trips/Blue]]\n'},2)],
  ['external move',doc(base,snapshot('Maps/Elsewhere.md',text)),{external:true}],
];
const prepare=[send(1,10,[create(1,file,text),create(2,'B.md','[[entry]]\n')]),sync(),sync(2)];
for(const [l,first,settings] of edits)for(const [r,second,options] of edits){
  // Both observe the same initial notes. The first writer reaches the log
  // while the second is disconnected. A restart intervenes in some runs.
  add(l+' before '+r,[...prepare,send(1,11,first,settings),send(2,12,second,options),read(1),read(2),sync(),
    ...(cases.length%3===0?[restart(2),read(2)]:[]),sync(2),sync(1),read(1),read(2)]);
}

for(const order of [[1,2,3],[1,3,2],[2,1,3],[2,3,1],[3,1,2],[3,2,1]]){
  const keys=[10,11,12,13,14,15,16];
  add('three writers '+order.join('/'),[...prepare,sync(3),
    send(1,11,edit({patch:{colour:'red'}})),send(1,12,edit({add:{tags:['north']}})),
    send(2,13,rename(file,'Tasks/moved.md')),send(2,14,edit({patch:{valley:true}})),
    send(3,15,edit({remove:{tags:['two']}})),send(3,16,edit({add:{tags:['south']}})),restart(3),
    ...order.map(n=>sync(n)),...order.map(n=>sync(n)),...order.map(n=>read(n,keys))],3);
}

// The device ID and durable store survive a restart. Switching the planner
// must not change a pending projection, a log replay or a later rename.
const switches=[1,2,3];
const swapped=d=>({...restart(d),planner_slot:d%3+1});
const observe=d=>read(d,[10,11,12,13,14]);
const target='Notes/B.md',source='Notes/A.md';
const title='[[ B |Link]] [[B]] [t](<B.md#Part two> "Title") ![[\u00a0Notes/B.md\u00a0#Top |cover]]';
const origin='---\nlink: "[[ /Notes/B.md |see]]"\n---\n'+title+'\n';
const startLinks=[send(1,10,[create(1,target,'Self [home](B.md "title")\n'),
  create(2,source,origin),create(3,'Notes/New.md','Local shadow\n')]),sync(),sync(2),sync(3)];
const settleLinks=[...switches.map(n=>sync(n)),...switches.map(observe)];
for(const order of [[1,2,3],[1,3,2],[2,1,3],[2,3,1],[3,1,2],[3,2,1]]){
  add('link replay and field edits '+order.join('/'),[...startLinks,
    send(1,11,rename(target,'New.md')),
    send(2,12,edit({patch:{owner:'two'}},2)),
    send(3,13,edit({patch:{title:'from three'}})),
    ...switches.flatMap(n=>[observe(n),swapped(n),observe(n)]),
    ...order.map(n=>sync(n)),...settleLinks],3);
}
for(const loss of ['disconnect','connected'])for(const [suffix,to] of [['spacing','New folder/C d.md'],['unicode','\u00a0Été.md'],['shadow','New.md']]){
  add('link replay after lost reply '+loss+' '+suffix,[...startLinks,
    send(1,11,rename(target,to)),sync(1,{lose_append:loss}),observe(1),swapped(1),observe(1),
    send(2,12,edit({patch:{peer:true}},2)),sync(2),swapped(2),observe(2),
    sync(1,{advance:5000}),sync(3),observe(3),
    send(3,13,rename(to,'Final.md')),observe(3),swapped(3),observe(3),sync(3),...settleLinks],3);
}
add('link replay after conflicting rename',[...startLinks,
  send(1,11,rename(target,'Docs/C.md')),send(2,12,{...rename(target,'D.md'),guard:'Self [home](B.md "title")\n'}),
  sync(),swapped(2),sync(2),observe(2),swapped(3),sync(3),send(3,13,edit({patch:{after:true}},2)),
  sync(3),...settleLinks],3);
add('link replay with updates disabled',[...startLinks,
  send(2,11,{...rename(target,'New.md'),update_refs:false}),swapped(2),observe(2),
  sync(2),sync(),swapped(1),send(1,12,edit({patch:{after:true}})),sync(),...settleLinks],3);
add('link replay in one queued batch',[...startLinks,
  send(3,11,[rename(target,'First/C.md'),rename(source,'Ref.md',2),edit({patch:{batch:true}},3)]),
  send(3,13,rename('First/C.md','Final/F.md')),
  observe(3),swapped(3),observe(3),send(2,12,edit({patch:{parallel:true}})),sync(2),sync(3),...settleLinks],3);

export default cases;
