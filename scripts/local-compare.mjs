// Replay identical public calls against a fresh folder for every engine.
// The reference runs the unmodified upstream wrapper AND the Rust addon.
// Every step includes a digest of all visible Markdown and catalog bytes.
import assert from 'node:assert/strict';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {join,resolve} from 'node:path';
import {Collection as Local} from '../lib/local.mjs';
import {Collection as Snapshot,loadEngine} from '../lib/node.mjs';

process.env.MDBASE_NATIVE=resolve('.reference/node/rust.node');
const {Collection:Connect}=await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js');

const {values}=parseArgs({options:{
  steps:{type:'string',default:'160'},backend:{type:'string'},filter:{type:'string',default:'.'},
  debug:{type:'boolean'},apps:{type:'string',multiple:true,default:[]}
}});
const steps=Number(values.steps);
assert.ok(Number.isSafeInteger(steps)&&steps>=0&&steps<=5000);
const suites=new RegExp(values.filter);
const targets=values.backend?[values.backend]:['native','wasm'];
for(const name of targets)assert.ok(['native','wasm','standalone','addon','hybrid','hybrid-control'].includes(name));

// Pin each upstream package instance to a different shared library.
// Refuse any fallback to a system or npm build.
let addon;
const hybrid=values.backend==='hybrid'||values.backend==='hybrid-control';
if(hybrid){
  assert.ok(process.env.MDBASE_PLANNER_LOG,'Run make hybrid-parity to collect planner evidence');
  process.env.MDBASE_PLANNER_TARGET=values.backend==='hybrid'?'embedded':'rust';
}
if (hybrid || targets.includes('addon')) {
  const prefix='../.reference/helpers/runtime/packages/mdbase/';
  const ref=await import(prefix+'dist-node/node/native.js');
  const other=await import(prefix+'dist-addon/node/native.js');
  const {createRequire}=await import('node:module');
  const require=createRequire(import.meta.url);
  const reference=process.env.MDBASE_NATIVE;
  assert.equal(ref.native(),require(reference));
  try {
    process.env.MDBASE_NATIVE=resolve(hybrid?'build/hybrid.node':'build/mdbase-blood.node');
    assert.equal(other.native(),require(process.env.MDBASE_NATIVE));
    assert.notEqual(ref.native(),other.native());
    ({Collection:addon}=await import(prefix+'dist-addon/node/index.js'));
  } finally { process.env.MDBASE_NATIVE=reference; }
}

const hash=text=>createHash('sha256').update(text).digest('hex');
const bytes=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const copyLabel=text=>text.replace(/ \(conflict [a-f0-9]{8} \d{4}-\d\d-\d\d\)(?=\.\w+$)/,' (conflict DEVICE DATE)');
const recordId=/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const privateFolder=process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build';
const task=fs.readFileSync('examples/tasks/_types/task.md','utf8').split('lifecycle:\n')[0]+'---\n';

function snapshot(root) {
  const entries=[];
  function walk(prefix) {
    for(const item of fs.readdirSync(join(root,prefix),{withFileTypes:true})){
      const path=prefix+item.name;
      if(item.name.startsWith('.'))continue;
      if(item.isDirectory())walk(path+'/');
      else if(item.isFile())entries.push([copyLabel(path),hash(fs.readFileSync(join(root,path)))]);
      else assert.fail('Unexpected filesystem node at '+path);
    }
  }
  walk('');
  entries.sort((a,b)=>bytes(a[0],b[0]));
  return Object.fromEntries(entries);
}

async function trace(backend,name,actions) {
  const root=resolve(fs.mkdtempSync(join(privateFolder,'folder-api-')));
  const api=backend==='rust'?Connect:(backend==='addon'||hybrid)?addon:Local;
  const options=api===Local?{backend}:{};
  const ids=new Map(),log=[];
  let c,cursor;
  const filename=path=>join(root,path);
  function put(path,content) {
    fs.mkdirSync(join(filename(path),'..'),{recursive:true});
    fs.writeFileSync(filename(path),content);
  }
  function identity(id){
    if(!ids.has(id))ids.set(id,'@id/'+ids.size);
    return ids.get(id);
  }
  function normalize(value,key='') {
    if(typeof value==='string'){
      if(key==='cursor') {
        assert.match(value,/^\d+:\d+(?::\d+)?$/);
        return '@cursor';
      }
      if(recordId.test(value))return identity(value);
      return copyLabel(value.replaceAll(root,'@root'));
    }
    if(key==='since') {
      assert.ok(Number.isSafeInteger(value)&&value>0);
      return '@since';
    }
    if(Array.isArray(value)){
      const rows=value.map(v=>normalize(v));
      if(key==='backlinks')rows.sort();
      if(key==='changes')rows.sort((a,b)=>bytes(a.path,b.path));
      return rows;
    }
    if(!value || typeof value!=='object')return value;
    return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,normalize(v,k)]));
  }
  async function step(label,action) {
    let answer,result;
    try {
      answer=await action(c);
      result={ok:answer??null};
    } catch(e) {
      if(e.name!=='MdbaseError')throw e;
      const {name,code,message,help,location,details}=e;
      result={error:{name,code,message,help,...(location!==undefined?{location}:{}),...(details!==undefined?{details}:{})}};
    }
    const files=snapshot(root);
    const entry={label:name+'/'+label,result:normalize(result),disk:hash(JSON.stringify(files))};
    if(values.debug)entry.files=files;
    log.push(entry);
    return answer;
  }
  async function open(init) {
    await c?.close();
    c=undefined;
    await step(init?'init':'open',async()=>{
      c=await (init?api.init(root,init,options):api.open(root,options));
      return c.root;
    });
    assert.ok(c,name+' could not open on '+backend+' '+JSON.stringify(log.at(-1)));
  }
  const run=(method,...args)=>step(method,()=>c[method](...args));
  async function changes() {
    const page=await run('changes',cursor);
    if(page)cursor=page.cursor;
  }
  try {
    await actions({put,open,step,run,changes,root,filename,backend});
    assert.ok(log.length);
    if(values.debug)fs.writeFileSync('build/local-'+backend+'-'+name+'.json',JSON.stringify(log));
    return log;
  } finally {
    await c?.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}

// Wire diagnostics on a returned record are intentionally narrower than
// full validation. A configured zone also changes ordering across the fold.
async function temporal({open,run,put}) {
  const config="spec_version: '0.3.0'\nsettings:\n  validation: ";
  const layout=(level='error',zone='')=>put('mdbase.yaml',config+level+'\n'+(zone?'  timezone: '+zone+'\n':''));
  layout();
  put('_types/event.md',[
    '---','kind: mdbase.type','name: event','version: 1','schema:',
    '  dialect: json-schema-2020-12','  value:','    type: object','    properties:',
    '      due: { anyOf: [{type: string, format: date-time}, {type: string, format: local-date-time}] }',
    '---','',
  ].join('\n'));
  await open();
  const row=await run('create',{path:'local.md',frontmatter:{type:'event',title:'Dawn',due:'2026-11-01T01:30'}});
  const fixed=await run('create',{path:'offset.md',frontmatter:{type:'event',due:'2026-11-01T06:00:00Z'}});
  const changed=await run('update',row,{set:{title:'Morning'}});
  await run('get',row);
  await run('validateOne',changed);
  await run('get',fixed);
  await run('validate');
  const order=()=>run('query',{types:['event'],order_by:[{field:'due',direction:'asc'}]});
  await order();
  for(const [level,zone] of [['error','America/New_York'],['error','America/Los_Angeles'],['off',''],['error','']]){
    layout(level,zone);
    await run('rescan');
    await run('get',row);
    await order();
    await run('validateOne',row);
  }
  await open();
  await run('get',changed);
  await run('validate');
}

async function basics({open,run,changes,put,filename}) {
  await open({timezone:'UTC',name:'Notebook'});
  await changes();
  await run('catalog');
  const a=await run('create',{path:'A.md',frontmatter:{title:'A',n:7,tags:['x']},body:'First [[B]]\n'});
  const b=await run('create',{path:'B.md',frontmatter:{title:'B',n:3},body:'Second [[A|link]] and [[unknown]]\n'});
  await changes();
  for(const target of [a,b,{id:a.id},{path:b.path},'A.md','absent.md']){
    await run('get',target);
    await run('document',target);
    await run('links',target);
    await run('validateOne',target);
  }
  const next=await run('update',a,{ifRevision:a.revision,set:{n:2,checked:true},add:{tags:['y','y']},remove:{tags:['x']}});
  await run('rename',a,'stale.md',{ifRevision:a.revision});
  const dest=await run('rename',next,'Elsewhere.md',{ifRevision:next.revision});
  await run('links',b);
  await changes();
  await run('batch',[{op:'update',target:b,set:{n:33}},{op:'create',path:'B.md',body:'collision'}]);
  await run('batch',[{op:'update',target:b,set:{n:44}},{op:'delete',target:'absent.md'}]);
  await run('get',b);
  await run('query',{where:'n > 1',order_by:[{field:'n',direction:'desc'}],include_body:true});
  await run('batch',[{op:'update',target:b,set:{other:'x'}},{op:'create',path:'🍋.md',body:'Hello [[B]]\n'}]);
  await changes();
  await open();
  await changes();
  await run('get',a);
  await run('get','A.md');
  await run('get',dest.path);
  await run('links',b);
  put('B.md','unstructured\n');
  await run('rescan');
  await run('get',b);
  await changes();
  fs.renameSync(filename('Elsewhere.md'),filename('Moved.md'));
  await run('rescan');
  await run('get',a);
  await run('get','Elsewhere.md');
  await changes();
  await run('delete',b);
  await run('get',b);
  await changes();
  await run('validate');
  await run('holds');
  await run('status');
}
async function guarded({open,run,put,changes}) {
  await open({timezone:'UTC'});
  put('_mdbase/types/task.md',task);
  await run('rescan');
  await run('types');
  await run('catalog');
  const a=await run('create',{path:'First.md',type:'task',frontmatter:{title:'First',status:'open',priority:2}});
  await changes();
  await run('create',{path:'Duplicate.md',type:'task',frontmatter:{title:'First',status:'open'}});
  await run('create',{path:'Invalid.md',type:'task',frontmatter:{title:'',status:'what?',priority:55}});
  await run('batch',[{op:'create',path:'Good.md',body:'first'},{op:'update',target:a,set:{priority:50}}]);
  await run('get','Good.md');
  await changes();
  put('Bad.md','---\ntype: task\nstatus: waiting\n---\n');
  put('Bad yaml.md','---\ntitle: [\n---\n');
  await run('rescan');
  await run('validate');
  await run('validateOne','Bad.md');
  await run('get','Bad.md');
  await run('update','Bad yaml.md',{set:{title:'no'}});
  await run('update','Bad.md',{set:{title:'Second',status:'done'}});
  await run('validate');
  put('_mdbase/types/task.md','broken');
  put('Changed.md','external\n');
  await run('rescan');
  await run('catalog');
  await run('validate');
  await run('get','Changed.md');
  await open();
  await run('catalog');
  await run('validate');
  await run('get',a);
  put('_mdbase/types/task.md',task);
  await run('rescan');
  await run('get','Changed.md');
  await run('query',{types:['task'],include_body:true});
  await run('validate');
}

async function faults({open,run}) {
  await open({timezone:'UTC'});
  const a=await run('create',{path:'A.md',frontmatter:{n:2,tags:['x']},body:'first'});
  for(const target of ['../escape.md','missing.md',{id:'invalid'},'A',a.path,{path:'A.md'},{id:'11111111-1111-4111-8111-111111111111'}]){
    await run('get',target);
    await run('validateOne',target);
  }
  for(const input of [
    {},{type:'absent'},{path:'A.md'},{path:'A.md',document:'x',body:'mixed'},
    {path:'../escape.md'},{path:'/bad.md'},{path:'not-a-record.txt'},{path:'bad\\path.md'},
    {path:'_mdbase/types/bad.md'},{path:'C.md',document:'---\nx: [\n---\n'},
    {path:'D.md',body:42},{path:'E.md',type:'missing'},
  ])await run('create',input);
  for(const input of [
    {set:{n:3},unset:['n']},{ifRevision:'bad'},{add:{n:['x']}},{remove:{n:[1]}},
    {ifRevision:'sha256:'+'0'.repeat(64),set:{n:3}},{add:{tags:[{}]}},{set:{'n.value':2}},
  ])await run('update',a,input);
  for(const query of [
    {where:'a +'}, {where:'undefinedIdentifier == 3'},{limit:0},{limit:-1},{offset:-2},
    {where:true},{types:12},{include_body:1},{select:['n','no']},{order_by:[{field:'n',direction:'up'}]},
    {timezone:'Mars/Olympus'},{bad:true},{projections:{}},{order_by:'wrong'},{where:'n > 1',limit:1,offset:1},
  ])await run('query',query);
  await run('resolveHold','no',{how:'delete'});
  await run('resolveHold',a.id,{how:'use'});
  await run('resolveHold',a.id,{how:'take_theirs'});
  await run('changes','bad');
  await run('batch',[]);
  await run('delete','missing.md');
}

async function editor({open,run,put}) {
  await open({timezone:'UTC'});
  for(const how of ['keep_mine','take_theirs','use','delete','keep_both']){
    const path=how+'.md';
    const r=await run('create',{path,body:'base\n'});
    put(path,'outside\n');
    await run('replace',r,'inside\n',{ifRevision:r.revision});
    await run('rescan');
    await run('status');
    await run('holds');
    await run('get',r);
    await open();
    await run('holds');
    put(path,'second save\n');
    await run('rescan');
    await run('resolveHold',r.id,how==='use'?{how,text:'chosen\n'}:{how});
    await run('status');
    await run('get',r);
    await run('holds');
  }
}

async function generated({open,run,changes}) {
  let state=0x74c37904;
  const rand=n=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%n;};
  const path=i=>'Tasks/Note '+i+'.md';
  const item=i=>({path:path(i),frontmatter:{n:i,title:'Title '+i,done:false,tags:['a','b']},
    body:'Body '+i+' [[Note '+((i+1)%16)+']]\n'});
  await open({timezone:'UTC'});
  for(let i=0;i<16;i++)await run('create',item(i));
  await changes();
  for(let i=0;i<steps;i++){
    const n=rand(20),p=path(n),k=rand(18);
    if(i%57===56)await open();
    if(k<3)await run('get',p);
    else if(k===3)await run('create',item(n));
    else if(k===4)await run('delete',p);
    else if(k===5)await run('replace',p,'Replacement '+i+'\n');
    else if(k===6)await run('rename',p,path(rand(20)),{updateRefs:rand(2)===0});
    else if(k===7)await run('links',p);
    else if(k===8)await run('document',p);
    else if(k===9)await run('validate');
    else if(k===10)await run('batch',[{op:'update',target:p,set:{n:i}},{op:'update',target:path(rand(20)),body:'end '+i+'\n'}]);
    else if(k===11)await run('update',p,{add:{tags:['t'+i%4]},remove:{tags:['a']}});
    else if(k===12)await run('update',p,{unset:['title']});
    else if(k<16)await run('update',p,{set:{n:rand(23),done:i%2===0}});
    else await run('query',{where:'n >= '+rand(17),order_by:[{field:'n',direction:rand(2)?'asc':'desc'}],
      include_body:!!rand(2),limit:rand(6)+1,offset:rand(2)});
    if(i%11===0)await changes();
  }
  await run('query',{include_body:true});
  await run('validate');
}

// Construct each setup fixture once. Both implementations see precisely
// the same input bytes. This is a test of opening and using those bytes.
async function provisioned(paths) {
  const apps=paths.map(path=>JSON.parse(fs.readFileSync(path,'utf8')));
  const hasTasks=apps.some(a=>a.id==='dev.tasknotes.app');
  const library=apps.some(a=>a.id==='dev.example.library');
  const initial={'Notes/Start.md':'---\ntitle: Introduction\n---\nSee [[Other]].\n','Notes/Other.md':'Other\n'};
  if(library)initial['Library.base']=fs.readFileSync('examples/setup/Library.base','utf8');
  if(hasTasks) {
    for(let n=0;n<36;n++){
      const name='Example '+n;
      initial['Tasks/'+name+'.md']='---\ntags: [task]\ntitle: '+name+'\nstatus: open\ndateCreated: "2025-10-04T08:00:00Z"\ndue: "2026-02-01"\n---\n# '+name+'\n\nSee [[Start]].\n';
    }
  }
  const setup=new Snapshot(await loadEngine('wasm'),initial);
  for(const app of apps) {
    const records=app.id==='dev.example.library'?JSON.parse(fs.readFileSync('examples/setup/starters.json','utf8')):[];
    const options={seed:'ab'.repeat(32),clock:'2026-02-01T12:23:12Z',timezone:'UTC',records};
    const review=setup.assessSetup(app,options);
    assert.ok(review.applicable,app.id+' '+review.status);
    setup.applySetup(app,review,{records});
  }
  const files=setup.snapshot();
  assert.ok(files['mdbase.yaml']);
  console.log('fixture',apps.map(a=>a.id).join(', '),Object.keys(files).length,'files');
  return async ({open,run,put,changes})=>{
    for(const [path,doc] of Object.entries(files))put(path,doc);
    await open();
    await changes();
    await run('catalog');
    const types=await run('types');
    assert.ok(types.length);
    await run('validate');
    const page=await run('query',{include_body:true});
    assert.ok(page.records.length>=2);
    for(const r of page.records){
      await run('document',r);
      await run('get',r.path);
      await run('links',r);
      await run('validateOne',r);
    }
    for(const name of types)await run('query',{types:[name],limit:7,order_by:[{field:'file.path',direction:'asc'}]});
    if(hasTasks) {
      assert.equal(page.records.filter(r=>r.types.includes('task')).length,36);
      await run('query',{types:['task'],where:'status == "open"',limit:10,offset:6,include_body:true});
      await run('query',{types:['task'],where:'due <= date("2026-02-01")',order_by:[{field:'title',direction:'desc'}]});
    }
    if(library) {
      assert.equal(page.records.filter(r=>r.types.includes('book')).length,2);
      await run('query',{types:['book'],where:'author == "Virginia Woolf"'});
      await run('update','Books/The Odyssey.md',{set:{status:'reading'}});
    }
    const intro=await run('get','Notes/Start.md');
    await run('update',intro,{set:{editor:'local'}});
    await changes();
    await run('links','Notes/Other.md');
    await open();
    await run('get',intro);
    await run('query',{where:'editor == "local"'});
  };
}

// The library's 1,000-op admission limit and its 1,000 change page
// limit are independent. Start partway into one version. Never assume the
// two stores assigned random IDs in the same relative order.
async function limits({open,run,step,backend}) {
  await open({timezone:'UTC'});
  const ops=Array.from({length:1003},(_,i)=>({op:'create',path:'items/'+i+'.md',body:'row '+i}));
  const old=await run('changes');
  assert.equal(await run('batch',ops),undefined);
  const created=[...await run('batch',ops.slice(0,3)),...await run('batch',ops.slice(3))];
  const first=await stepPage(old.cursor,true);
  const second=await stepPage(first.cursor,false);
  const last=await stepPage(second.cursor,false);
  assert.deepEqual([first.changes.length,second.changes.length,last.changes.length],[1000,3,0],backend);
  const union=[...first.changes,...second.changes];
  assert.equal(new Set(union.map(row=>row.id)).size,1003);
  const expected=new Map(created.map(r=>[r.id,r.path]));
  for(const row of union) {
    assert.equal(row.kind,'put');
    assert.equal(row.path,expected.get(row.id));
  }
  async function stepPage(cursor,split) {
    let page;
    await step('change page',async c=>{
      page=await c.changes(cursor);
      assert.equal(page.reset,false);
      assert.equal(page.cursor.split(':').length,split?3:2);
      return {length:page.changes.length,reset:page.reset};
    });
    return page;
  }
}

async function portable({open,run,changes}) {
  await open({timezone:'UTC'});
  const source=await run('create',{path:'Source.md',frontmatter:{label:'ok'}});
  await changes();
  for(const path of ['','NUL.md','CON.md','Notes/COM1.md','Data/trail ./X.md','Test|x.md','./Test.md',
      '.hidden.md','.obsidian/s.md','.mdbase/A.md','𓄿'.repeat(64)+'.md','Alpha../x.md','A.md ',
      'A:.md','record/.x.md','../outside.md','a//b.md','NFD/e\u0301.md','X'.repeat(260)+'.md',
      'x/'.repeat(520)+'nn.md','foo~1.md','Notes/xx?.md','node_modules/A.md','Directory/quote".md']){
    await run('create',{path,body:'Test\n'});
  }
  await run('rename',source,'Source.md');
  await run('rename',source,'NUL.md');
  await run('batch',[{op:'update',target:source,set:{label:'invalid'}},{op:'create',path:'COM1.md',body:'no'}]);
  await run('batch',[{op:'create',path:'one.md'},{op:'create',path:'one.md'}]);
  await run('batch',[{op:'update',target:source,body:'ok'},{op:'update',target:source,body:'oops'}]);
  await run('get',source);
  await changes();
  await run('query');
}

async function outside({open,run,put,step}) {
  await open({timezone:'UTC'});
  const cap=1024*1024;
  const a=await run('create',{path:'Existing.md',body:'prior\n'});
  await step('local large record',async c=>{
    const wide=await c.create({path:'Wide.md',body:'L'.repeat(cap+3)});
    return [wide.path,wide.revision,wide.body.length];
  });
  put('Existing.md',Buffer.of(255,254));
  put('Oversized.md','Ü'.repeat(cap/2+1));
  put('Edge.md','b'.repeat(cap));
  put('New.md','added\n');
  put('Bad.md',Buffer.of(0,235,0));
  put('Notes/CON.md','rejected');
  put('bad~1.md','rejected');
  put('Ω.md','\ufeffUnicode\n');
  const inspect=async()=>{
    await run('query');
    await run('status');
    await run('validate');
    await run('get',a);
    await run('get','Bad.md');
    await run('get','Oversized.md');
    await step('accepted body sizes',async c=>{
      const edge=await c.get('Edge.md'),api=await c.get('Wide.md');
      return [edge.body.length,api.body.length,edge.revision,api.revision];
    });
  };
  await run('rescan');
  await inspect();
  await open();
  await inspect();
  await run('update','New.md',{set:{seen:true}});
  await run('update','Wide.md',{body:'shortened by API\n'});
  put('Existing.md','fixed\n');
  put('Bad.md','also fixed\n');
  put('Oversized.md','short\n');
  await run('rescan');
  await run('query');
  await run('get',a);
  await run('validate');
}

async function registry({open,run,put,filename,step}) {
  // Connect's actual eight-file Reader bootstrap fixture. An absent or
  // malformed dependency must not make partial contracts or other edits live.
  const {resources}=JSON.parse(fs.readFileSync('.reference/node/runtime/crates/local-host/tests/fixtures/reader-semantic-digests/bundle.json'));
  const schema=resources.find(r=>r.path.startsWith('schemas/'));
  assert.equal(resources.length,8);
  for(const {path,document} of resources)if(path!==schema.path)put(path,document);
  await open();
  const check=async expected=>{
    await run('rescan');
    assert.equal(await run('settle',5000),true);
    const result=await run('catalog');
    assert.equal(result.contracts.length,expected);
    await run('types');
    await run('validate');
  };
  await check(0);
  put(schema.path,'{"type":"not-a-schema-type"}');
  await check(0);
  put(schema.path,schema.document);
  await check(3);
  const saved=await run('create',{path:'Title.md',body:'known\n'});
  assert.ok(saved?.id);
  put(schema.path,'{"type":"not-a-schema-type"}');
  put(saved.path,'edited externally\n');
  await check(3);
  // After repair and reintroduction of the same bad bytes, the pinned
  // store may re-admit other files under its prior registry. Preserve and
  // compare both complete results. The hosted Blood port defers the round.
  await step('reintroduced-before-close',db=>db.get(saved));
  await open();
  await check(3);
  await step('reintroduced-after-open',db=>db.get(saved));
  put(schema.path,schema.document);
  await check(3);
  assert.equal((await run('get',saved)).body,'edited externally\n');
  // Fresh bad bytes must block the whole round on every backend.
  put(schema.path,'{"type":"never-a-schema-type"}');
  put(saved.path,'pending\n');
  await check(3);
  assert.equal((await run('get',saved)).body,'edited externally\n');
  put(schema.path,schema.document);
  await check(3);
  assert.equal((await run('get',saved)).body,'pending\n');
  for(const {path,document} of resources)assert.equal(fs.readFileSync(filename(path),'utf8'),document);
}

async function inventory({open,run,put,filename}) {
  const key=n=>'type'+String(n).padStart(4,'0');
  const file=n=>'_types/'+key(n)+'.md';
  const content=n=>'---\nkind: mdbase.type\nname: '+key(n)+'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n';
  put('mdbase.yaml',"spec_version: '0.3.0'\n");
  for(let n=0;n<1024;n++)put(file(n),content(n));
  await open();
  await run('rescan');
  assert.equal(await run('settle',10000),true);
  assert.deepEqual(await run('types'),[]);
  fs.unlinkSync(filename(file(1023)));
  await run('rescan');
  assert.equal(await run('settle',30000),true);
  assert.equal((await run('types')).length,1023);
  await open();
  assert.equal((await run('types')).length,1023);
}

const programs={basics,temporal,guarded,faults,editor,generated,portable,limits,outside,registry,inventory};
if(suites.test('library'))programs.library=await provisioned(['examples/setup/reading.json']);
if(values.apps.length && suites.test('apps'))programs.apps=await provisioned(values.apps);

let total=0,errors=0;
const different=[];
for(const [name,run] of Object.entries(programs)) {
  if(!suites.test(name))continue;
  const reference=await trace('rust',name,run);
  errors+=reference.filter(r=>r.result.error).length;
  total+=reference.length;
  for(const backend of targets){
    const actual=await trace(backend,name,run);
    assert.equal(actual.length,reference.length);
    let failures=0,documented=0;
    for(const [index,want] of reference.entries()){
      const got=actual[index];
      if(isDeepStrictEqual(got,want))continue;
      if(!hybrid && /^registry\/reintroduced-(before-close|after-open)$/.test(want.label)) {
        const body='known\n';
        assert.equal(want.result.ok.body,'edited externally\n');
        assert.equal(want.result.ok.revision,'sha256:'+hash(want.result.ok.body));
        assert.deepEqual(got,{...want,result:{ok:{...want.result.ok,body,revision:'sha256:'+hash(body)}}});
        documented++;
        continue;
      }
      failures++;
      different.push({index,backend,want,got});
    }
    console.log(backend,name,reference.length-failures-documented+'/'+reference.length,'matched',
      documented?documented+' documented differences for reintroduced rejected schemas':'');
  }
}
if(different.length) {
  fs.writeFileSync('build/folder-diffs.json',JSON.stringify(different,null,2));
  console.log(different.length,'differences saved to build/folder-diffs.json');
  process.exitCode=1;
}
assert.ok(total);
console.log(total,'operations per target including',errors,'rejected. Every operation compares the visible file bytes.');
