// Full installer reviews, resource-only plans, prospective starter writes
// and every resulting byte. The standalone inventory substitutes for a
// replica head. Feed that *same* trusted test head to the reference adapter.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine, wasmEngine, plan, nextFiles} from '../lib/node.mjs';
import {rustBytes, instant, seed} from './rust-collection.mjs';

const dev=process.argv.includes('--dev');
const binary=dev?'build/dev':'build/mdbase';
const native=nativeEngine(binary), wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
function id(path) {
  const bytes=createHash('sha256').update(path).digest();
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  return bytes.toString('hex',0,16).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/,'$1-$2-$3-$4-$5');
}
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?
  '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const project=app=>({application_id:app.id,declaration_digest:hash(canonical(app)),
  requirements:{configuration:app.requirements.configuration??[]},
  provisions:{configuration:app.provisions?.configuration??[],type_packs:app.provisions?.type_packs??[]}});
const utf8=file=>readFileSync(file,'utf8');
const fixture=name=>utf8('.reference/runtime/crates/core/tests/tasknotes_upgrade/'+name);
const current=JSON.parse(fixture('rc23.json')),old=JSON.parse(fixture('rc20.json'));
const apps=process.argv.filter(file=>file.endsWith('.json')).map(file=>JSON.parse(utf8(file)));
const metadata={'mdbase.yaml':"spec_version: '0.3.0'\n"};
const view={'Views/Planning.base':"views:\n  - type: table\n    name: Planning\n"};
const story={path:'Notes/Welcome.md',document:'# Hello\n\nOpen [[Getting started]].\n'};
const cases=[];
const op='assess_collection_setup', resources='assess_collection_resources';
function test(label,files,request,extra={}) {
  const operation={op,...(request.records?.length?{clock:instant,seed}:{}),...request};
  cases.push({label,files,operation,...extra});
  if(!request.records&&!extra.onlyFull) cases.push({label:label+' (resources)',files,operation:{...operation,op:resources},...extra});
}
function applyRequest(request,r){
  return {...request,op:'apply_collection_setup',assessment_digest:r.assessment_digest,collection_revision:r.collection_revision,provision_digest:r.provision_digest};
}
function install(label,files,request,extra={}){
  test(label,files,request,extra);
  const r=plan(native,files,{op,...request}).results[0];
  if (!r.applicable) {
    if(extra.canBlock) return files;
    throw new Error(label+' failed '+JSON.stringify(r.error??r.review?.packs.map(x=>[x.id,x.status])));
  }
  return nextFiles(files,plan(native,files,applyRequest(request,r)));
}
function setup(clauses=[],type_packs=[],app='dev.mdbase.journal'){
  const configuration=clauses.map(([path,value],i)=>({id:'demo-'+i,path,predicate:'contains',value}));
  return {application_id:app,declaration_digest:hash(app+'-v1'),requirements:{configuration},
    provisions:{configuration:configuration.map(({id,path,value})=>({requirement:id,operation:'set_add',path,value})),type_packs}};
}
function provision(name,mode='managed',doc,version='1.0.0'){
  const source='types/'+name+'.md',target='_types/'+name+'.md';
  const document=doc??'---\nkind: mdbase.type\nname: '+name+'\nversion: 1\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n';
  return {manifest:{kind:'mdbase.type-pack',id:'dev.mdbase.'+name,version,
    resources:[{source,target,kind:'type',mode,digest:hash(document)}]},resources:[{source,document}]};
}
const base=['/settings/record_extensions','base'],md=['/settings/record_extensions','md'];
const settings=[md,base,['/x-obsidian/bases/include','Views/**/*.base']];
const kiosk=provision('kiosk'),journal=provision('journal','seed'),club=provision('club');
const example=setup(settings,[kiosk,journal,club]);
const raw=entry=>entry.resources[0].document;
const custom=raw(kiosk)+'My notes.\n';
const curated='Editor notes\n\n'+raw(club);
const live={'_types/kiosk.md':custom,'_types/club.md':curated};
const vote={'_types/kiosk.md':hash(custom),'_types/club.md':hash(curated)};
const manifest={manifest_version:1,id:example.application_id,name:'Demo',requirements:example.requirements,provisions:example.provisions};
const pinned=project(manifest);
const starter={setup:example,records:[story]};
const checked={setup:example,adopt:vote};
const task='_types/task.md';
const installedTask=()=>({
  setup:setup([], [current],'dev.tasknotes.app')
});
function definitions(){
  test('empty',{}, {setup:setup()});
  test('omitted arrays',metadata,{setup:{application_id:'dev.app',declaration_digest:hash('a')}});
  test('app projection',metadata,{application:manifest});
  test('explicit projection',metadata,{setup:pinned});
  const files={...metadata,...view,'Notes/Existing.md':'leave\n'};
  const ready=install('three packs',files,{setup:example});
  test('pack receipts',ready,{setup:example});
  test('previously installed by another app',ready,{setup:{...example,application_id:'another.app',declaration_digest:hash('v2')}});
  test('receipt refresh',ready,{setup:{...example,declaration_digest:hash('v2')}});
  test('existing view and ordinary file', {...files,'doc.log':'original'}, starter);
  test('malformed view', {...files,'bad.base':'[]\n'}, {setup:example});
  test('oversized view',{...files,'big.base':'#'.repeat(1048577)},starter);
  test('multiple view candidates',Object.fromEntries(Array.from({length:62},(_,i)=>['view-'+i+'.base',i%7?'views: []\n':'[]\n'])),starter);
  test('folder changes',{'mdbase.yaml':metadata['mdbase.yaml']+'settings: {types_folder: Metadata/Types, contracts_folder: Definitions}\n'},{setup:example});
  test('two blocked packs',live,{setup:example});
  test('one reviewed',live,{setup:example,adopt:{'_types/kiosk.md':hash(custom)}});
  test('both reviewed',live,checked);
  test('different local revision',live,{...checked,adopt:{...vote,'_types/club.md':hash('older')}});
  test('adoption of newly declared target',{},checked);
  test('adoption of unchanged target',ready,{...checked,adopt:{'_types/kiosk.md':hash(raw(kiosk))}});
  test('duplicate pack',{}, {setup:setup([], [kiosk,kiosk])});
  test('installed by another option',{}, {setup:setup([], [{provision:kiosk,options:{installed_by:'dev.other'}}])});
  test('typed wrapper',{}, {setup:setup([], [{provision:kiosk,options:{installed_by:'dev.mdbase.journal'}}])});
  test('unrecognized metadata',{}, {setup:{...example,unknown:true}});
  test('declaration digest',{}, {setup:{...example,declaration_digest:hash('bad').toUpperCase()}});
  test('missing array',{}, {setup:{...example,provisions:{configuration:null}}});
  test('too many packs',{}, {setup:setup([],Array.from({length:17},(_,i)=>provision('demo'+i)))});
  test('extension list out of bounds',{}, {setup:setup(Array(129).fill(base))});
  test('corrupt receipt',{'mdbase.provisions.yaml':'kind: different\n'},{setup:example});
  test('corrupt pack lock',{'mdbase.lock.yaml':'[]\n'},{setup:example});
  test('no changes skip starters',ready,starter);
  test('configuration blocks starters',{'mdbase.yaml':"spec_version: '0.3.0'\nx-obsidian: bad\n"},starter);
  test('pack conflict skips starters',live,starter);
  test('skip occupied path',{...files,[story.path]:'Existing!\n'},starter);
  test('case path alias',{...files,[story.path.toLowerCase()]:'Existing!\n'},starter);
  test('reserved type path',files,{...starter,records:[{...story,path:'_types/kiosk.md'}]});
  test('invalid starter frontmatter',files,{...starter,records:[{...story,document:'---\nbad: [\n---\n'}]});
  test('malformed starter type',files,{...starter,records:[{...story,document:'---\ntype: missing\n---\n'}]});
  test('repeated id',files,{...starter,records:[{...story,id:id('a')},{...story,id:id('a'),path:'Guest.md'}]});
  test('equivalent starter paths',files,{...starter,records:[story,{...story,path:story.path.toLowerCase()}]});
  test('too many starters',files,{...starter,records:Array.from({length:33},(_,i)=>({...story,path:i+'.md'}))});
  test('starter sizes',files,{...starter,records:[{...story,document:'x'.repeat(262144)}]});
  for(const path of ['file.base','/.md','../folder/note.md','bad\\name.md','a'.repeat(1023)+'.md','ok.MD']){
    test('starter path '+path.slice(0,32),files,{...starter,records:[{...story,path}]});
  }
  const many=Array.from({length:32},(_,i)=>({path:'Notes/guest-'+i+'.md',document:'---\ntitle: "Hi '+i+'"\n---\nWelcome.\n'}));
  test('maximum starters',files,{...starter,records:many});
}
function configuration(){
  const existing=[
    "", "name: Demo\n", "spec_version: 0.3.0\nsettings:\n  id_field: uid\n",
    "# retain\r\nspec_version: '0.3.0'\r\nsettings:\r\n  record_extensions: [md] # list\r\n",
    "spec_version: '0.3.0'\nx-obsidian: {bases: {include: ['*.base']}}\n",
    "spec_version: '0.3.0'\nsettings: {record_extensions: [base, md]}\n",
    "x-custom:\n  group:\n    tags: [one, two]\n",
    "x-custom:\n  group:\n    tags: 5\n",
    "x-custom: []\n",
    "x-custom: null\n",
    "x-custom: {group: {tags: [null, 0, true, false, x]}}\n"
  ];
  for(const [n,text] of existing.entries()) {
    for(const [i,value] of [true,false,null,0,1.25,12,'one','Ångström','opt/in'].entries()) {
      const rows=[['/x-custom/group/tags',value],base];
      if(i%3===0) rows.push(['/x-custom/group/allowed',i]);
      if(i%4===0) rows.push(['/x-other/renamed~1key/field~0','\\x']);
      test('config '+n+'/'+i,{'mdbase.yaml':text},{setup:setup(rows)});
    }
  }
  for(const path of ['/x-ok','/settings/tags','/x-demo/~2','/x-demo/-','/x-demo/7','/x-demo//other','/x-key/liste','/x-u/with space','/x-A/markdown','/x-key/inner/tags']){
    test('key '+path,metadata,{setup:setup([[path,'added']])});
  }
  for(const ext of ['base','Base','md2','daily-log','yaml_file','.base','../md','_file',0,null]){
    test('extension '+ext,metadata,{setup:setup([[base[0],ext]])});
  }
}
function generated(){
  const prompt='---\nkind: mdbase.type\nname: ticket\nversion: 1\nmatch:\n  where: {type: ticket}\n'+
    'schema: {dialect: json-schema-2020-12, value: {type: object}}\nlifecycle:\n  on_create:\n    set:\n'+
    '      a: {uuid: true}\n      b: {ulid: true}\n      c: {uuid: true}\n      d: {ulid: true}\n'+
    '      e: {uuid: true}\n      created: {now: true}\n      opened: {today: true}\n---\n';
  const declaration=setup([], [provision('ticket','seed',prompt)]);
  for(let i=0;i<32;i++){
    const entropy=hash('generated-'+i).slice(7);
    const clock=new Date(Date.UTC(2001+i,i%12,12,i%24,i,29,i*17)).toISOString();
    const records=Array.from({length:i+1},(_,j)=>({path:'Tickets/'+j+'.md',document:'---\ntype: ticket\ntitle: T'+j+'\n---\n'}));
    test('generated values '+i,metadata,{setup:declaration,records,clock,seed:entropy});
  }
}
function tasknotes(){
  const first={setup:setup([], [old],'dev.tasknotes.app')};
  const next=installedTask();
  const stock=install('stock rc20',metadata,first);
  const updated=install('stock to rc23',stock,next);
  test('unchanged TaskNotes',updated,next);
  const missing={...updated};
  delete missing[task];
  test('restore removed task starter',missing,next);
  const known={'mdbase.yaml':fixture('mdbase.yaml')};
  for (const [path,doc] of Object.entries(stock)){
    if(path.startsWith('_schemas/tasknotes/')||path.includes('/tasknotes.task/0.3.0-rc.6.md')) known[path]=doc;
  }
  for(const key of [task,'_types/todos.md','_types/Work/list.md']){
    for (const [label,doc] of [['plugin',fixture('task.md')],['legacy',fixture('legacy-rc3.md')],['stock',stock[task]],['latest',updated[task]]]){
      const local={...known,[key]:doc};
      const request=next;
      test('task '+key+' '+label,local,request);
      test('used task '+key+' '+label,{...local,'Tasks/Example.md':'---\ntags: [task]\ntype: task\n---\n'},{...request,records:[story]});
    }
  }
  test('two independent custom task types',{...known,'_types/mine.md':fixture('task.md'),'_types/yours.md':fixture('task.md')},next);
  for(const d of [old,current]){
    const request={setup:setup(settings,[d],'dev.tasknotes.app')};
    test(d.manifest.version+' and configuration',view,{...request,records:[story,{path:'Tasks/New.md',document:'---\ntags: [task]\nstatus: open\n---\nTask\n'}]});
  }
}

function declarations(){
  for(const application of apps) {
    const request={application};
    const installed=install(application.id+' fresh',{},request);
    test(application.id+' current',installed,request);
    test(application.id+' with starter and base',view,{...request,records:[story]});
    const config="spec_version: '0.3.0'\nsettings:\n  types_folder: Meta/Types\n  contracts_folder: Meta/Contracts\n";
    test(application.id+' custom layout',{'mdbase.yaml':config},request);
    test(application.id+' metadata change',installed,{application:{...application,name:application.name+' new'}});
    for (const other of apps) if(other.id!==application.id) {
      test(application.id+' then '+other.id,installed,{application:other});
    }
  }
  for (const order of [apps,apps.toReversed()]){
    let files={...metadata,...view};
    for(const application of order){
      files=install('together '+order[0].id+' -> '+application.id,files,{application},{canBlock:true});
    }
    for (const application of order) test('revisit '+order[0].id+' -> '+application.id,files,{application});
  }
}
if(process.argv.includes("--generated")) generated();
else if(!process.argv.includes('--apps-only')){
  definitions();
  if(!process.argv.includes('--short')){configuration();tasknotes();generated();}
}
if(apps.length) declarations();
function compareRow(row) {
  // Human-readable reasons may differ. The target, action, reason presence,
  // installed flag, adoption eligibility and exact reviewed digest must agree.
  const x=structuredClone(row);
  if (x.review) for(const p of x.review.packs) for(const r of p.resources){
    if(Object.hasOwn(r,'reason')) r.reason=true;
  }
  return x;
}
const differences=[];
let generatedCount=0;
let operations=0,changes=0,blocked=0,approved=0,creations=0,skips=0;
const run=(engine,c,r)=>plan(engine,c.files,r);
function check(label,actual,expected){
  if(!isDeepStrictEqual(actual,expected)){
    differences.push({label,actual,expected});
    if(differences.length<=10) console.error(label,JSON.stringify(actual)?.slice(0,62),JSON.stringify(expected)?.slice(0,62));
  }
}
for(let i=0;i<cases.length;i+=16){
  const group=cases.slice(i,i+16);
  if(process.argv.includes("--progress")) console.log(i,group[0].label);
  const rows=group.map(c=>{
    const {label,files,operation}=c;
    const n=run(native,c,operation), w=run(wasm,c,operation);
    const a=n.results[0];
    check(label+' (native/wasm)',n,w);
    assert.deepEqual(n.changes,{},label);
    const {application,...other}=operation;
    const setup=application?project(application):operation.setup;
    const input={...other,setup};
    if(input.records) input.records=input.records.map(r=>({id:id(r.path),...r}));
    const ordinary=Object.fromEntries(Object.entries(files).filter(([path])=>path.endsWith('.log')||
      path.endsWith('.base')&&!files['mdbase.yaml']?.includes('record_extensions')));
    const resources=Object.fromEntries(Object.entries(files).filter(([path])=>path.endsWith('.bak')||path.endsWith('.json')));
    const clock=input.clock?{instant:Date.parse(input.clock),date:input.clock.slice(0,10),seed:'sha256:'+input.seed}:{};
    return {c,a,req:{files,ordinary,resources,head:a.collection_revision,operations:[input],...clock}};
  });
  const oracle=rustBytes(rows.map(r=>JSON.stringify(r.req)).join('\n')+'\n').toString('utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
  for (const [j,{c,a}] of rows.entries()) {
    const {label,operation}=c;
    const expected=compareRow(oracle[j].results[0]);
    const actual=compareRow(a);
    const full=operation.op===op;
    operations++;
    if(!expected.valid||!actual.valid){
      check(label+' verdict',actual.error?.code??'ok',expected.error?.code??'ok');
      blocked++;
      continue;
    }
    if(full){
      const apply=applyRequest(operation,a);
      const n=run(native,c,apply), w=run(wasm,c,apply);
      check(label+' (apply native/wasm)',n,w);
      if(!a.applicable){
        check(label+' blocked',n.results[0].error?.code,'collection_setup_conflict');
        assert.deepEqual(n.changes,{});
        blocked++;
      } else {
        check(label+' applied',n.results[0].valid,true);
        approved++;
      }
      for(const row of actual.records??[]) if(row.action==='create') creations++; else skips++;
      actual.changes=n.changes;
    } else actual.changes=actual.resource_changes;
    if(label.startsWith('generated values ')){
      const notes=Object.entries(expected.changes).filter(([k])=>k.startsWith('Tickets/'));
      assert.equal(notes.length,operation.records.length,label);
      for(const [,source] of notes){
        for(const field of ['a','b','c','d','e'])assert.ok(source.includes('\n'+field+': '),label);
        generatedCount+=5;
      }
    }
    changes+=Object.keys(expected.changes).length;
    for(const [k,v] of Object.entries(expected)) check(label+' '+k,actual[k],v);
  }
}
console.log({operations,approved,blocked,changes,creations,skips,generatedCount,applications:apps.length,differences:differences.length});
if(differences.length) {
  writeFileSync('build/setup-differences.json',JSON.stringify(differences,null,2));
  process.exitCode=1;
}
