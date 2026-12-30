// Generate untrusted, but typed, single mutations. The fixture adapter
// constructs actual mdbn_core operations. No expected answer is supplied.
// The Rust driver checks the compact view against a complete view before
// comparing either answer to Core. Every mismatch fails the run.
import {readFileSync,writeFileSync,mkdirSync,openSync,closeSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const stale=hash('outside draft\n');
const [settings,attach,,,unindex,reindex]=JSON.parse(readFileSync('examples/files.json','utf8')).mutations.map(x=>x.ops[0]);
// Repeat the standard corpus with a large configuration so every planner
// can use its resident catalog. The extra YAML comment changes no setting.
const resident=process.argv.includes('--resident');
const config='spec_version: 0.3.0\nsettings:\n  timezone: UTC\n  id_field: uid\n'+
  (resident?'# '+ 'Catalog 🪵 '.repeat(128)+'\n':'');
const body='é🎒 east\nWest.\n';
const source='---\nuid: lake-01\ntitle: Camp\narea: {name: East}\ntags: [red, green]\n---\n'+body;
const common={
  files:{'mdbase.yaml':config,'Lake/Camp.md':source,'Town/Camp.md':'Town stay\n',
    'Town/Guide.md':'[[Camp]] [Lake](../Lake/Camp.md) ![Map](../maps/Fern.png)\n',
    'Lake/Guide.md':'[[Camp|Here]] [[lake-01]] [[/Town/Camp]]\n','Eden.md':'Eden\n'},
  ids:{lake:'Lake/Camp.md',town:'Town/Camp.md',local:'Lake/Guide.md',distant:'Town/Guide.md',eden:'Eden.md'},
  tombstones:{dead:{path:'Closed.md',document:'Last trip\n'}},
  objects:{map:{kind:'ordinary',path:attach.path,content:attach.content}},
  file_tombstones:{gone:{kind:'ordinary',path:'closed.png',content:attach.content}},
  inclusion:settings.settings,
};
const tiny={files:{'mdbase.yaml':config,'Lake/Camp.md':source},ids:{lake:'Lake/Camp.md'}};
const rows=[];
const emit=(group,ops,state=tiny,source='api',options={})=>{
  for(const stage of ['submit','head','resurrect']){
    rows.push({group,request:{state,mutations:[{source,stage,ops,...options}]}});
  }
};
const create={op:'create',id:'new',path:'New.md',body:'First trip\n'};
const update={op:'update',id:'lake',patch:{title:'Lake'}};
const rename={op:'rename',id:'lake',from:'Lake/Camp.md',to:'First.md',update_refs:true};
const changed={op:'document',id:'lake',base:{path:'Lake/Camp.md',document:source},new:{path:'Lake/Camp.md',document:'Summer\n'}};
const move={op:'file_move',id:'map',from:attach.path,to:'map.png',update_refs:true};
const resource={op:'resource_put',path:'_types/trip.md',document:'---\nname: trip\n---\n'};
const drop={op:'delete',id:'lake'};
const remove={op:'file_delete',id:'map'};
const blob={op:'file_put',id:'photo',path:'new.png',content:{...unindex.content,size:52}};

emit('empty',[]);
for(const count of [999,1000,1001]){
  emit('size',Array.from({length:count},(_,i)=>({op:'delete',id:'ghost-'+i})));
}
for(const op of [create,update,rename,drop,resource,changed,move,remove,attach,settings,blob,unindex,reindex]){
  for(const origin of ['external','api']){
    emit('origin',[op],common,origin);
    emit('origin',[changed,op],common,origin);
  }
}
const paths=['','.', '..','/a.md','a/../b.md','b/./c.md','a//b.md','a.md/','../a.md','a\\b.md','a\0.md',
  'a\n.md','a\u0080.md','a\u007f.md','.mdbase','.mdbase/tmp.md','_types/a.md','mdbase.yaml','map.PNG','New.md',
  'Lake/Camp.md','lake/camp.MD','New.MD','New.yaml','Outside.txt','Tête.md','Te\u0302te.md',' .md','nested/.hidden.md',
  'b'.repeat(1021)+'.md','b'.repeat(1022)+'.md','❄'.repeat(341)+'.md'];
for(const path of paths){
  const edits=[{...create,path},{...create,path,document:'X'},{...resource,path},{...rename,to:path},
    {...rename,from:path},{...move,to:path},{...attach,path},{...blob,path},{...changed,new:{...changed.new,path}}];
  for(const edit of edits){
    emit('path',[edit],common);
    emit('precedence',[{op:'create',id:edit.id||'first',path:'First.md'},edit],common);
  }
}
for(const first of [create,update,rename,drop,changed,resource,blob,attach,remove,move,settings]){
  for(const second of [create,update,rename,drop,changed,resource,blob,attach,remove,move,settings]){
    emit('pair',[first,second],common);
    emit('pair',[first,second],common,'external');
  }
}
const fields=['','tags','tags.name','tags[0]','tags[]','tags[*]','tags.0','tags.','area','area.name','.area.name',
  '/area/name','/area','/tags/0','/a~1b','/a~0b','/a~2b','/', '//','[1]','A.b.c','a..b','a[','a[01]','a\\b',
  'a[123456789012345678901234]','two words','å','é','1','-1','true','null','.', 'title','uid','__proto__'];
for(const k of fields){
  const patch={[k]:'V'};
  const add={[k]:['one','two']};
  const remove={[k]:['two']};
  const unset=[k];
  const base=[{key:k,observed:'Camp'}];
  for(const delta of [{patch},{unset},{add},{remove},{add,remove},{unset,patch},{base},{base,unset},{base,patch},
    {unset,patch:{area:null}},{add,unset:['tags.name']},{patch:{tags:['yellow']},remove}]){
    emit('field',[{op:'update',id:'lake',...delta}]);
  }
}
for(const [first,end] of [[0,0],[0,1],[1,2],[2,2],[2,3],[3,4],[2,6],[0,6],[6,2],[0,19],[19,19],[20,20],[1e9,1e9]]){
  const one={start:first,end,insert:'✨'};
  const next={start:end,end,insert:' + '};
  for(const body_edits of [[one],[one,next],[next,one],[one,one]]){
    for(const base of [{body_base:hash(body)},{body_base:stale},{body_base:hash(body),body_base_text:'never'},
      {body_base:hash(body),body:'another'},{body_base_text:body},{}]){
      emit('body',[{op:'update',id:'lake',body_edits,...base}]);
    }
  }
}

for(const id of ['lake','local','town','map','dead','gone','other']){
  for(const base of [{},{if_revision:stale},{if_revision:hash(source)}]){
    for(const template of [update,{...update,require_live:true},drop,{...drop,base_revision:stale},
      rename,{...rename,update_refs:false},changed,{...changed,new:null},{...changed,base:null},
      {op:'document',new:null,base:null},move,remove,blob,attach]){
      const op={...template,id,...base};
      emit('ownership',[op],common);
    }
  }
}
for(const value of [null,0,1,false,true,'0','no','a\nb','on','-','*','a # x','2026-04-20','Z: x',
  ' a','a ','','1e3','a\tb','1,2',1e-7,0.01234567890123456,1e27,1e-28,-1e-9,Number.MAX_SAFE_INTEGER,
  -Number.MAX_SAFE_INTEGER,[],{},['no',null,9],{second:2,first:1},[{item:'Test',count:0.5}],{items:[6,[5]]}]){
  const patch={z:value,a:value};
  emit('value',[{...update,patch}]);
  emit('value',[{...create,frontmatter:patch}]);
  emit('value',[{op:'update',id:'lake',add:{tags:[value]}}]);
}
for(const n of [29,30,31,32,47,48,49,50,51,61,62,63,64,65,66,74]){
  const value=Array.from({length:n}).reduce(v=>[v],3);
  emit('depth',[{...update,patch:{list:value}}]);
}
// Pass these lexemes unrounded through the Rust bridge, including the
// distinction between an integral float and an integer. The planner's
// field domain is signed i64. File descriptor counters are unsigned.
for(const spelling of ['9007199254740993','-9007199254740993','9223372036854775807','-9223372036854775808',
  '0.0','-0.0','2.0','9007199254740992.0','-3.141592653589793','5e-324','2.2250738585072014e-308',
  '1.7976931348623157e308','1.0000000000000002','9.99e-25','1.0000000000000002e20']){
  const number=JSON.rawJSON(spelling);
  emit('number',[{...update,patch:{first:number,second:[number]}}]);
  emit('number',[{...create,frontmatter:{roundtrip:number}}]);
  emit('number',[{...update,patch:{count:number},base:[{key:'count',observed:number}]}]);
}
for(const wide of ['9007199254740993','9223372036854775807','9223372036854775808','18446744073709551615']){
  const n=JSON.rawJSON(wide);
  for(const key of ['size','part_size','id_epoch']){
    emit('counter',[{...blob,content:{...blob.content,[key]:n}}],common,'external');
  }
  emit('counter',[{...attach,id:'new',path:'hi.png',mtime:undefined,content:{...attach.content,key_epoch:n}}],common,'external');
}

const task=readFileSync('examples/tasks/_types/task.md','utf8');
const notes={...common,files:{...common.files,'_types/task.md':task,
  'Lake/Camp.md':source.replace('uid: lake-01','type: task\nstatus: open\npriority: 2\nuid: lake-01'),
  'Town/Camp.md':'---\ntype: task\ntitle: Walk\nstatus: done\n---\n[[Camp]]\n'}};
const commands=[
  {patch:{title:'Walk'}},{patch:{title:'walk',priority:6}},{patch:{status:'done'}},
  {patch:{title:'Late',status:'sleep',priority:9,due:'tomorrow'}},
  {patch:{type:'other',status:false}},{patch:{tags:[44,'no',null]}},
  {patch:{title:'New'},base:[{key:'title',observed:'Before'}]},
  {patch:{title:'New'},base:[{key:'title',observed:null}]},
  {patch:{area:{name:'South'}},base:[{key:'area',observed:{name:'West'}}]},
  {patch:{area:{name:'South'}},base:[{key:'area'}]},
  {unset:['title']},{unset:['type','title']},{unset:['area.name'],base:[{key:'area',observed:{name:'East'}}]},
  {add:{tags:['green','blue','blue']}},{remove:{tags:['green','absent']}},
  {add:{tags:['sky']},remove:{tags:['red']},body:'[[Camp]] [[New place]]\n'},
  {body:'[[Town/Camp]] [Me](Camp.md) [[lake-01]] [[Missing]]\n'},
  {body:'[[#anchor]]\n[[/Eden]] [[Lake/Guide|Read]]\n',body_base:stale},
  {body:'Eden\n',body_base:hash('Eden\n'),body_base_text:'Eden\n'},
];
for(const changes of commands){
  for(const validation of ['error','off','warn']){
    for(const conflict_mode of ['record','reject']){
      emit('task',[{op:'update',id:'lake',...changes}],notes,'api',{validation,conflict_mode});
    }
  }
}
for(const status of ['open','late',undefined]){
  for(const title of ['Ready','Walk','',undefined]){
    for(const validation of ['error','off','warn']){
      emit('creation',[{op:'create',id:'new',path:'New.md',frontmatter:{type:'task',status,title},
        body:'[[Camp]] and [[missing]]\n'}],notes,'api',{validation});
    }
  }
}
const links=['[[Camp]]','[[Camp.md]]','[[camp#Area|The place]]','[[../Lake/Camp]]','[[lake-01]]','[[Lake/Camp]]',
  '[[/Lake/Camp.md#heading]]','[the lake](../Lake/Camp.md#heading)','[trail](<../Lake/Camp.md>)',
  '[[lake/./Camp]]','[[../../escaped/Camp]]','![[Lake/Camp|100]]','[pic](../maps/Fern.png)',
  '[[maps/Fern.png]]','[[New]] [[Camp]] [[Lake/Camp]]','[[Lake/../Lake/Camp]] [[Camp]]\n'];
for(const spelling of links){
  const state={...common,files:{...common.files,'Town/Guide.md':spelling+'\n',
    'Lake/Guide.md':spelling+'\n','Lake/Camp.md':source+spelling+'\n','Other/New.md':'Previously here\n'},
    ids:{...common.ids,shadow:'Other/New.md'}};
  for(const to of ['New.md','Lake/New.md','New Place/New.md','New Place/Trail.md','Lake/camp.md',
    'Town/Camp.md','camp.md','New#1.md','Тропа.md']){
    for(const update_refs of [false,true])emit('rewrite',[{...rename,to,update_refs}],state);
  }
  for(const op of [drop,remove,move,{...move,to:'new images/Lake.png'}]){
    emit('rewrite',[op],state);
    emit('rewrite',[op],state,'external');
  }
}
// JSON Pointer array tokens must be canonical decimal u64 values. Numeric
// strings with leading zeros can still name independent mapping properties.
const pointers={files:{'file.md':"---\nnest: {'00': before, '01': other, '0': zero, '1': first, '10': second}\n---\nText\n"},ids:{key:'file.md'}};
for(const token of ['00','01','0000000000000000000000000000','0','-0','1','-1','10','18446744073709551615',
    '18446744073709551616','999999999999999999999','١','1x','~1','foo.bar','foo[]','foo[1]','']){
  emit('pointer',[{op:'update',id:'key',unset:['/nest/'+token]}],pointers);
}
// These low-level Core decisions trust the operation's declared role.
// Guard applications that materialize a plan in a one-ID/one-file store.
for(const [roles,op] of [[false,{...blob,id:'lake'}],[false,{...changed,new:{path:'mdbase.yaml',document:'configuration'}}],
  [false,{...changed,new:{path:'map.png',document:'wrong'}}],[true,blob],[true,changed],[true,rename]]){
  rows.push({roles,group:'roles',request:{state:common,mutations:[{source:'api',stage:'submit',ops:[op]}]}});
}
const options=process.argv.slice(2);
const targets=options.filter(x=>!x.startsWith('--'));
const dir=resolve(process.env.MDBASE_TEST_DIR||'build');
const input=resolve(dir,resident?'boundary-resident.jsonl':'boundary-cases.jsonl');
mkdirSync(dir,{recursive:true});
const groups=new Map();
for(const r of rows)groups.set(r.group,(groups.get(r.group)||0)+1);
console.log(rows.length,'boundary cases',Object.fromEntries(groups));
writeFileSync(input,rows.map(r=>JSON.stringify(r)+'\n').join(''));
if(!options.includes('--capture')){
  for(const backend of targets.length?targets:['native','wasm','embedded']){
    assert(['native','wasm','embedded'].includes(backend));
    const errors=resolve(dir,'planner-errors-'+backend+'.jsonl');
    const from=openSync(input,'r');
    const out=openSync(errors,'w');
    const args=[backend,'--probe'];
    if(process.env.MDBASE_DEV&&backend!=='embedded')args.push(backend==='native'?'build/dev':'build/dev.wasm');
    let run;
    try{
      run=spawnSync('build/history-bridge',args,{stdio:[from,out,'pipe'],encoding:'utf8'});
    }finally{
      closeSync(from);
      closeSync(out);
    }
    if(run.error)throw run.error;
    console.log(backend,run.stderr.trim());
    if(run.status!==0){
      const counts={};
      for(const line of readFileSync(errors,'utf8').split('\n').filter(Boolean)){
        const d=JSON.parse(line);
        const key=rows[d.case].group+' '+d.field;
        counts[key]=(counts[key]||0)+1;
      }
      console.error(counts);
    }
    assert.equal(run.status,0,'inspect '+errors+' and '+input);
    const stats=JSON.parse(run.stderr.trim());
    assert.equal(stats.histories,rows.length);
    if(resident){
      assert.equal(stats.catalog_misses,0);
      assert.ok(stats.catalog_refs>=rows.length/2,'resident planner was not exercised');
    }
    assert.equal(stats.structured,rows.length);
    assert.equal(stats.exact,stats.structured,'inspect diagnostic wording with MDBASE_PLAN_MESSAGES');
    assert(stats.targeted>0&&stats.incoming>0&&stats.rejected>0);
    assert(stats.role_blocked>=3&&stats.role_ok>=3);
    assert.equal(stats.role_ok+stats.role_blocked+stats.rejected,rows.length);
    assert.equal(readFileSync(errors).length,0);
    rmSync(errors);
  }
  if(!options.includes('--keep'))rmSync(input);
}
