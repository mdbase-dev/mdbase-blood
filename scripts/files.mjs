// Connect's typed file planner runs over a separate in-memory state. Compare
// the entire effect history, conflicts, notes, tombstones and final state.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {residentChecks} from './check-resident.mjs';
import {rustBatch} from './rust-collection.mjs';
import {recordLinks,fileLinks} from './link-spelling-cases.mjs';

const dev=process.argv.includes('--dev');
const native=nativeEngine(dev?'build/dev':'build/mdbase');
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
const hex = s => createHash('sha256').update(String(s)).digest('hex');
const hash = s => 'sha256:'+hex(s);
const blob = (s,n=Buffer.byteLength(String(s)))=>({
  kind:'blob',revision:hash(s),size:n,blob_id:hex('b'+s),id_epoch:1,part_size:8388608,
});
const attachment = (s,n=Buffer.byteLength(String(s)))=>({
  kind:'attachment_v1',revision:hash(s),size:n,collection:'52876130-c113-47c5-84b1-784fcd575a75',
  key_epoch:3,attachment_id:hex('a'+s),manifest_hash:hash('m'+s),
});
const config = {'mdbase.yaml':'spec_version: "0.3.0"\n'};
const empty = {files:config,ids:{}};
const object = (path,content,kind='ordinary')=>({path,content,kind});
const put = (id,path,content,guards={})=>({op:content.kind==='blob'?'file_put':'file_attach',id,path,content,...guards});
const move = (id,from,to,update_refs=false)=>({op:'file_move',id,from,to,update_refs});
const remove = (id,guards={})=>({op:'file_delete',id,...guards});
const settings = (include,exclude=[],max_size=null)=>({op:'sync_settings',settings:{include,exclude,max_size}});
const mutate = (one,flags={})=>({ops:Array.isArray(one)?one:[one],...flags});
const api={source:'api'}, recover={stage:'resurrect'}, restore={...api,...recover};
const resident=residentChecks();
const requests=[];
const add = (label,state,...mutations)=>requests.push([label,{op:'record_history',state,
  mutations:mutations.map(m=>({details:true,...m}))}]);
const a=blob('first'), b=attachment('first'), c=attachment('second'), large=blob('first',1048577);
const other=attachment('second',1099511627776), fresh=attachment('large',1048578);
const path='Photos/Trip.jpg';
const revisions=[{}, {if_revision:a.revision}, {if_revision:c.revision}, {base:a.revision}, {base:c.revision}];
const sources=[{},api,recover,restore,{...api,conflict_mode:'reject'}];
for (const flags of sources) {
  for (const held of [a,b]) {
    const existing={...empty,objects:{f:object(path,held),g:object('taken.png',c)}};
    const tomb={...empty,file_tombstones:{f:existing.objects.f}};
    for (const guards of revisions) {
      for (const alt of [a,{...a,id_epoch:3},b,{...b,key_epoch:4},c]) {
        add('put',existing,mutate(put('f',path,alt,guards),flags));
      }
      add('remove',existing,mutate(remove('f',guards),flags));
      add('repeated-remove',tomb,mutate(remove('f',guards),flags));
      add('recreate',tomb,mutate(put('f',path,c,guards),flags));
      add('new',empty,mutate(put('f',path,a,guards),flags));
    }
    for (const name of ['New.PNG',path.toLowerCase(),'TAKEN.png','new.md','mdbase.yaml','_types/item.md']) {
      for (const from of [path,'was.png']) {
        for (const guards of revisions.slice(0,3)) {
          const edit=mutate({...move('f',from,name),...guards},flags);
          add('move',existing,edit);
        }
      }
      add('move-deleted',tomb,mutate(move('f',path,name),flags));
      add('put-destination',existing,mutate(put('h',name,a),flags));
      add('put-wrong-path',existing,mutate(put('f',name,b),flags));
    }
    for (const [clock_ms,mtime] of [[23,23],[-17,-17],[4,0],[1,null]]) {
      add('mtime',existing,mutate(put('f',path,c,{mtime}),{...flags,clock_ms}));
    }
  }
  add('unknown-move',empty,mutate(move('f',path,'new.pdf'),flags));
  add('dismiss',empty,mutate({op:'conflict_dismiss',id:'f',mutation:'past'},flags));
}
const stats={traces:0,accepted:0,refused:0,mutations:0,ops:0,conflicts:0,notes:0,rewrites:0,restarts:0};
const actions={}, errors={}, diffs=[];
function compare() {
  while(requests.length) {
    const tests=requests.splice(0,24);
    const batch=tests.map(([,test])=>test);
    const want=rustBatch(batch.map(test=>({operations:[test]}))).map(x=>x.results[0]);
    const got=native.batch(batch);
    assert.deepEqual(wasm.batch(batch),got);
    resident.add(batch,got);
    for(const [i,expected] of want.entries()) {
      const [label,request]=tests[i];
      const received=got[i];
      const actual=received.valid?received:{valid:false,index:received.index,error:{code:received.error.code,reason:received.error.details?.reason??null}};
      stats.traces++;
      if(label.startsWith('spelling-')) {
        assert.equal(expected.valid,true);
        const count=expected.entries[0].details.link_rewrites.length;
        assert.equal(count>0,!label.endsWith('-untouched'),label+' '+request.state.files['Notes/A.md']);
      }
      stats.mutations+=request.mutations.length;
      for (const m of request.mutations) stats.ops+=m.ops.length;
      if (expected.valid) {
        stats.accepted++;
        for (const e of expected.entries) {
          stats.conflicts+=e.conflicts.length;
          stats.notes+=e.notes?.length??0;
          stats.rewrites+=e.details?.link_rewrites.length??0;
          for (const effect of e.effects) actions[effect.kind]=(actions[effect.kind]??0)+1;
        }
      } else {
        stats.refused++;
        const category=expected.error.reason??expected.error.code;
        errors[category]=(errors[category]??0)+1;
      }
      if(!isDeepStrictEqual(expected,actual)) {
        const step=expected.entries?.findIndex((entry,j)=>!isDeepStrictEqual(entry,actual.entries?.[j]));
        diffs.push({label,step,expected,actual,request});
      } else if (expected.valid && request.mutations.length>1) {
        const split=Math.floor(request.mutations.length/2);
        const prefix=wasm({...request,mutations:request.mutations.slice(0,split)});
        const tail=native({...request,state:prefix.state,mutations:request.mutations.slice(split)});
        assert.deepEqual({...tail,entries:[...prefix.entries,...tail.entries]},actual);
        stats.restarts++;
      }
    }
  }
}
compare();
function summary() {
  console.log('File planner vs Connect',JSON.stringify(stats));
  console.log('Effects',JSON.stringify(actions));
  console.log('Refusals',JSON.stringify(errors));
  if (diffs.length) {
    writeFileSync('build/file-diffs.json',stringify(diffs,2));
    console.log(diffs.length,'differ',JSON.stringify(diffs.reduce((s,x)=>(s[x.label]=(s[x.label]??0)+1,s),{})));
    process.exitCode=1;
  }
}

const original='---\ntype: task\ntitle: Fold\nstatus: open\n---\n📌 agenda\n';
const note='Diary/Agenda.md';
const lkind='unindexed_markdown';
const unindexed=(content,expected=null,path=note,id='f')=>({op:'unindexed_markdown_put',path,id,content,expected});
const demote=(content,prior_revision=hash(original),path=note)=>({op:'record_to_unindexed_markdown',path,id:'f',content,prior_revision});
const promote=(prior,document=original,path=note,id='f')=>({op:'unindexed_markdown_to_record',path,id,document,prior});
const index=(prior,document=original,path=note)=>({...promote(prior,document,path),op:'ordinary_file_to_record'});
const extend=(prior,content,path=note)=>({op:'ordinary_attachment_continuation',id:'f',prior,content,path});
const record={files:{...config,[note]:original},ids:{f:note}};
const oversized={...empty,objects:{f:object(note,large,lkind)}};
const tombstone={...empty,file_tombstones:oversized.objects};
const ordinary={...empty,objects:{f:object(note,blob(original))}};
const alternative={...empty,objects:{f:object(note,attachment(original))}};
const variants={empty,ordinary,alternative,record,oversized,tombstone,
  clash:{...empty,objects:{g:object(note,other,lkind)}},
  misplaced:{...empty,objects:{f:object(path,a)}},
  removed:{...empty,file_tombstones:ordinary.objects}};
for(const flags of sources.slice(0,4)) {
  for (const [name,state] of Object.entries(variants)) {
    for (const prior of [null,large,{...large,id_epoch:2},other]) {
      for (const incoming of [large,fresh]) add('oversized-'+name,state,mutate(unindexed(incoming,prior),flags));
    }
    for (const edit of [unindexed(other,large,'elsewhere.md'),unindexed(other,null,'x.pdf'),
      unindexed({...large,size:1048576}),demote(other),demote(a),demote(large,hash('before')),
      demote(other,hash(original),'elsewhere.md'),promote(large),promote({...large,part_size:4096}),
      promote(large,original,'another.md'),promote(large,'---\ninvalid: [\n---\nbad\n'),
      index(blob(original)),index(attachment(original)),index(blob(original),'edited'),index(a,'first',path),
      extend(blob(original),c),extend(attachment(original),b),extend(a,c,path),extend(blob(original),b,'other.md')]) {
      add(edit.op+'-'+name,state,mutate(edit,flags));
    }
  }
  for (const [name,document] of [
    ['malformed','---\nx: [\n---\n'],
    ['empty',''],['body','No frontmatter.\n'],['unicode',original.replaceAll('\n','\r\n')],
    ['large-scalar','---\nname: '+'🎈'.repeat(16385)+'\n---\n'],
    ['valid-scalar','---\nname: '+'🎈'.repeat(16384)+'\n---\n'],
    ['deep','---\nname: '+'['.repeat(33)+'5'+']'.repeat(33)+'\n---\n'],
  ]) {
    const prior=attachment(document);
    add('promote-'+name,{...empty,objects:{f:object(note,prior)}},mutate(index(prior,document),flags));
  }
  for (const test of [ordinary,oversized]) {
    const dup={...test,files:{...config,'_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8'),'A.md':original},ids:{g:'A.md'}};
    add('write-unique',dup,mutate(test===ordinary?index(blob(original)):promote(large),flags));
  }
}
const cycle=[
  mutate(extend(blob(original),attachment(original))),mutate(index(attachment(original)),api),
  mutate(demote(large)),mutate(unindexed(other,large),api),mutate(promote(other)),
  mutate({id:'f',base:{path:note,document:original},new:{path:'Now.md',document:'today'}}),
  mutate(demote(other,hash('today'),'Now.md')),
  mutate(move('f','Now.md','later.md')),mutate(remove('f',{base:hash('old')})),
  mutate(remove('f')),mutate(unindexed(fresh,null,'later.md')),
  mutate(promote(fresh,'again','later.md')),mutate({id:'f',base:{path:'later.md',document:'again'},new:null}),
];
for(let end=1;end<=cycle.length;end++) add('transition',ordinary,...cycle.slice(0,end));
compare();

// Media, size and directory filters are API rules. External observations
// and resurrection still pass through the planner's path checks.
for (const flags of sources.slice(0,4)) {
  for (const include of [[],['image'],['audio','video','pdf'],['other'],['other','pdf','audio','video','image']]) {
    const policy=settings(include,['Café///','private'],12);
    for (const extension of ['svg','avif','tIF','JPEG','webm_audio','m4a','Mp3','OPus','m4v','webm','ogv','pdf','jpg2','bin','']) {
      const f='x'+(extension?'.'+extension:'');
      add('media',empty,mutate(policy,api),mutate(put('f',f,a),flags));
    }
    for (const folder of ['CAFE\u0301/','private/','private2/','Café','']) {
      for (const n of [0,12,13,4294967297]) {
        add('folders',empty,mutate(policy,api),mutate(put('f',folder+'x.jpg',attachment('X',n)),flags));
      }
    }
    add('oversized-policy',empty,mutate(policy,api),mutate(unindexed(large),flags));
    add('continue-policy',ordinary,mutate(policy,api),mutate(extend(blob(original),c),flags));
    add('move-policy',oversized,mutate(policy,api),mutate(move('f',note,'private/Index.md'),flags));
  }
  add('duplicate',empty,mutate([put('f','a.jpg',a),put('g','A.jpg',b)],flags));
  add('duplicate',empty,mutate([put('f','a.jpg',a),put('f','b.jpg',b)],flags));
  add('settings',empty,mutate([settings([]),put('f','a.jpg',a)],flags));
  add('settings',empty,mutate([settings(['other']),settings([])],flags));
}
compare();

for(const [target,held] of [[path,object(path,c)],[note,oversized.objects.f]]) {
  const basename=target.split('/').at(-1);
  const from=target.split('/')[0];
  const files={...config,'A.md':'---\nlinks: ["[['+target+']]"]\n---\n![]('+target+') [['+target+'#Help|Docs]] [[/'+target+']] [['+basename+']]',
    'Z.md':'![picture](./'+target+')\n<https://example.org/'+target+'>',
    [from+'/hello.md']:'![]('+basename+')\n[['+basename+']] ![['+target+']]\n',
    'Else/comment.md':'\x60[['+target+']]\x60\n![](../'+target+')\n[['+target+'|Taken]]\n'};
  const state={files,ids:{a:'A.md',last:'Z.md',local:from+'/hello.md',elsewhere:'Else/comment.md'},objects:{f:held}};
  for(const flags of [...sources.slice(0,4),{...api,stage:'submit'}]) {
    add('delete-links',state,mutate(remove('f'),flags));
    for (const to of [target.toLowerCase(),'Other/new','my new folder/Èlan','Folder/😀/A','Root']) {
      const destination=to.includes('.')?to:to+basename.slice(basename.lastIndexOf('.'));
      for(const refs of [false,true]) {
        add('rewrite',state,mutate(move('f',target,destination,refs),flags),
          mutate(move('f',destination,target,refs),flags));
      }
    }
  }
}
compare();

// Compare each spelling in its own history so one difference cannot hide
// another. The declared link fields accept Markdown as well as wiki links.
const refs='---\nkind: mdbase.type\nname: refs\nmatch: {path_glob: "Notes/A.md"}\nschema:\n'
  +'  dialect: json-schema-2020-12\n  value: {type: object}\ncollection:\n  links:\n    ref: {}\n    refs[]: {}\n---\n';
for(const [kind,links,name,ext] of [['record',recordLinks,'B.md','.md'],['file',fileLinks,'photo.png','.png']]) {
  const from='Notes/'+name;
  const spelled=(label,text,pairs)=>{
    const files={...config,'_types/refs.md':refs,'Notes/A.md':text};
    const state=kind==='record'?{files:{...files,[from]:'Target\n'},ids:{a:'Notes/A.md',f:from}}
      :{files,ids:{a:'Notes/A.md'},objects:{f:object(from,b)}};
    for(const [to,stage] of pairs) {
      const edit=kind==='record'?{op:'rename',id:'f',from,to,update_refs:true}:move('f',from,to,true);
      add('spelling-'+kind+label,state,mutate(edit,{...api,stage}));
    }
  };
  const moved=[['Notes/Sub/C d'+ext,'submit'],['New'+ext,'head']];
  const every=[...moved,['Notes/Sub/C d'+ext,'head'],['New'+ext,'submit']];
  for(const link of links.rewritten) {
    spelled('-body','é '+link+' 🌵\n',moved);
    const field=JSON.stringify(link);
    spelled('-field','---\nref: '+field+' # keep\nrefs: ['+field+', other]\n---\nBody\n',moved);
  }
  for(const link of links.cut) {
    spelled('-body',link+'\n',moved);
    spelled('-untouched','---\nref: '+JSON.stringify(link)+'\n---\n',moved.slice(0,1));
  }
  for(const link of links.untouched) spelled('-untouched',link+'\n',moved.slice(0,1));
  spelled('-field','---\nref: '+name+'#Part\nrefs: [./'+name+', " [[ Notes/'+name+' ]] "]\n---\n',every);
  spelled('-body',links.rewritten.join(' ')+'\r\n'+links.untouched.join(' ')+'\r\n',every);
}
for(const stage of ['submit','head']) {
  const rename=to=>mutate({op:'rename',id:'f',from:'Notes/B.md',to,update_refs:true},{...api,stage});
  const text=recordLinks.rewritten.join('\n')+'\n';
  // A moved record repairs its own links but keeps the others as written.
  const self={files:{...config,'Notes/B.md':text+'[o](O.md "T") [[ Notes/O ]]\n','Notes/O.md':''},ids:{f:'Notes/B.md',o:'Notes/O.md'}};
  // A short name taken in the referrer's folder needs a path, even at the root.
  const shadow={files:{...config,'Notes/A.md':'[[B]] [[B|t]] [[B.md#Part]]\n','Notes/B.md':'','Notes/New.md':''},
    ids:{a:'Notes/A.md',f:'Notes/B.md',n:'Notes/New.md'}};
  for(const to of ['Notes/Sub/C d.md','New.md']) add('spelling-self',self,rename(to));
  for(const to of ['Notes/Sub/New.md','New.md']) add('spelling-shadowed',shadow,rename(to));
}
compare();

// Resurrect stale writes into differently occupied paths. Use the same
// identities repeatedly, with a checkpoint split at an arbitrary edit.
let seed=0x8c4d6f80;
const random=n=>Math.floor((seed=(Math.imul(seed,1664525)+1013904223)>>>0)*n/2**32);
const pick=list=>list[random(list.length)];
const names=['a.jpg','b.pdf','Café.png','M/2018.oga','B.PDF','cafe\u0301.png','M/C.pdf','hi (2).png'];
for (let i=0;i<56;i++) {
  const changes=[];
  for (let j=0;j<42;j++) {
    const id='file'+random(7);
    const destination=pick(names);
    const item=pick([a,b,c,blob('new '+i+j),attachment('other'+j)]);
    const flag=pick([recover,restore]);
    const edit=pick([put(id,destination,item,pick(revisions)),put(id,destination,item),remove(id,pick(revisions)),
      move(id,'before.jpg',destination,!!random(2)),unindexed(other,random(2)?null:fresh,pick(['n1.md','n2.md','N2.md']),id)]);
    if (j%7===3) changes.push(mutate([edit,put('parallel','fold/'+j+'.png',b)],flag));
    else if (j%9===2) changes.push(mutate([edit,{id:'text',new:{path:'Z.md',document:'![]('+destination+')\n'}}]));
    else changes.push(mutate(edit,flag));
  }
  add('random-guards',empty,...changes);
  add('random',empty,...changes.map((event,j)=>event.ops[1]?.id==='text'
    ? mutate([put('new'+j,'Unique/'+j+'.png',a),event.ops[1]]) : event));
}
compare();
summary();
await resident.finish();
