import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {Collection,openDirectory,openNativeSession,wasmEngine,wasmSessions} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const wasm=await wasmEngine(module);
const files=openDirectory(wasm,'examples/bases').files;
const create={cold:files=>new Collection(wasm,files),native:files=>openNativeSession(files,{executable}),
  wasm:async files=>(await wasmSessions(module))(files)};
const path='Views/Projects.base';
const opts={candidate_paths:true,property_types:{due:'date',scheduled:'date'},clock:'2026-12-02T00:00:00Z'};
for(const [name,open] of Object.entries(create)){
  test(name+' explains typed properties, tag requirements, revisions and candidate paths',async t=>{
    const db=await open(files);
    t.after(()=>db.close?.());
    const p=await db.explainBase(path,opts);
    const all=await db.executeBase(path,opts);
    assert.equal(p.revision,all.revision);
    assert.equal(p.now_ms,all.now_ms);
    assert.deepEqual(p.columns,all.columns);
    assert.deepEqual(p.semantic,{fields:['projects','status','tags','tasknotes_manual_order','title'],tags:true});
    assert.deepEqual(p.projection,{fields:['due','projects','scheduled','status','tags','tasknotes_manual_order','title'],tags:true});
    assert.deepEqual(p.counts,{included:0,unknown:3,excluded:6});
    assert.deepEqual(p.candidate_paths,['Tasks/speaker.md','Tasks/travel.md','Tasks/venue.md']);
    assert.ok(all.rows.every(row=>p.candidate_paths.includes(row.path)));
    assert.deepEqual(p.sort_directions,['DESC','ASC']);
    assert.equal(p.group_direction,'ASC');
    assert.equal(p.limit,null);
    assert.ok(!Object.hasOwn(await db.explainBase(path),'candidate_paths'));
    for(const [extra,pattern] of [[{if_revision:'stale'},/concurrent_modification/],
      [{cancelled:true},/query_cancelled/],[{max_steps:2},/query_budget_exceeded/],
      [{inventory_order:[]},/view_tie_order_not_captured/]]){
      await assert.rejects(async()=>db.explainBase(path,{...opts,...extra}),pattern);
    }
    if(name==='cold')return;
    const first=p.candidate_paths[0];
    const changed=files[first].replace('status: open','status: done');
    assert.notEqual(changed,files[first]);
    assert.ok((await db.sync({[first]:changed})).valid);
    assert.deepEqual((await db.explainBase(path,opts)).candidate_paths,p.candidate_paths.slice(1));
  });
  test(name+' keeps uncertain tags, ambiguous dates, dynamic reads and failures',async t=>{
    const data=Object.fromEntries(Object.entries(files).filter(([p])=>p.startsWith('_')||p==='mdbase.yaml'));
    data[path]='views:\n'+[
      'date(due) < today()','file.hasTag("project")','due.isEmpty() && false','false && due.isEmpty()',
      'note[other] == "open"','note.status == "open"'
    ].map((filter,i)=>'  - type: table\n    filters: '+JSON.stringify(filter)+'\n    order: '+(i===5?'[file.mtime,file.path]':'[file.name]')+'\n').join('');
    data['a.md']='---\ndue: 2026-12-01\ntags: [project/sub]\n---\n';
    data['b.md']='---\ndue: 2026-12-02\n---\n**#project**\n';
    data['c.md']='---\ndue: null\n---\n';
    const db=await open(data);
    t.after(()=>db.close?.());
    const plan=(index,timezone='UTC')=>db.explainBase(path,{...opts,index,timezone});
    const p=await plan(0);
    assert.equal(p.candidate.right.day,'2026-12-02');
    assert.deepEqual(p.counts,{included:1,unknown:2,excluded:1});
    assert.equal((await plan(0,'Europe/London')).counts.unknown,4);
    assert.equal((await plan(0,'-03:00')).candidate.right.day,'2026-12-01');
    assert.deepEqual((await plan(1)).candidate_paths,['a.md','b.md']);
    assert.deepEqual((await plan(2)).candidate_paths,['c.md']);
    assert.deepEqual((await plan(3)).candidate_paths,[]);
    assert.equal((await plan(4)).projection.detail,'raw_property_projection_unqualified');
    assert.deepEqual((await plan(5)).unavailable,[{index:0,detail:'file_time_not_captured'}]);
    await assert.rejects(async()=>db.executeBase(path,{...opts,index:2}),/typed_empty_property_unqualified/);
    assert.equal((await db.executeBase(path,{...opts,index:3})).matched,0);
  });
}
test('explain-base reads the same inventory via both command line hosts',()=>{
  const expected=new Collection(wasm,files).explainBase(path,opts);
  const commands=[[executable,[]]];
  if(!process.env.MDBASE_DEV)commands.push([process.execPath,['bin/mdbase-blood.mjs']]);
  for(const [cmd,prefix] of commands){
    const result=spawnSync(cmd,[...prefix,'-C','examples/bases','explain-base',path,'--clock',opts.clock,
      '--property-types',JSON.stringify(opts.property_types),'--candidate-paths'],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),expected);
  }
});

for(const [name,open] of Object.entries(create)){
  test(name+' reduces a read without changing display data, properties, pages or explicit budgets',async t=>{
    const db=await open(files);
    t.after(()=>db.close?.());
    const request={...opts,window:{offset:0,limit:2},row_properties:['priority','hours','projects'],
      'x-blood-index':true,'x-blood-scan':true};
    const execute=extra=>db.executeBase(path,{...request,...extra});
    const {['x-blood-index']:before,['x-blood-scan']:seen,...all}=await execute({});
    const {['x-blood-index']:after,['x-blood-scan']:scan,...narrow}=await execute({candidate_scan:true});
    assert.deepEqual(narrow,all);
    assert.deepEqual(seen,{tested:0,skipped:0,projected:0});
    assert.deepEqual(scan,{tested:9,skipped:6,projected:3});
    assert.equal(narrow.row_properties[0].properties.hours,all.row_properties[0].properties.hours);
    if(name!=='cold'){
      assert.equal(before,'build');
      assert.equal(after,'build');
      const reused=await execute({candidate_scan:true,window:{offset:1,limit:2}});
      assert.deepEqual(reused['x-blood-scan'],seen);
      assert.equal(reused['x-blood-index'],'reuse');
      const row='Tasks/speaker.md';
      assert.ok((await db.sync({[row]:files[row].replace('status: open','status: done')})).valid);
      const changed=await execute({candidate_scan:true});
      assert.equal(changed.matched,2);
      assert.equal(changed['x-blood-index'],'refresh');
      assert.deepEqual(changed['x-blood-scan'],{tested:1,skipped:1,projected:0});
    }
    const forced=await execute({candidate_scan:true,max_steps:1000000});
    assert.deepEqual(forced['x-blood-scan'],seen);
    await assert.rejects(async()=>execute({candidate_scan:true,max_allocation:64}),/query_budget_exceeded/);
  });
  test(name+' protects short circuits, dynamic fields and source admission in the raw scan',async t=>{
    const data=Object.fromEntries(Object.entries(files).filter(([p])=>p.startsWith('_')||p==='mdbase.yaml'));
    data[path]='views:\n'+[
      'due.isEmpty() && false','false && due.isEmpty()','note[key] == "open"',
      'file.hasProperty("status") && status == "open"','!due.isEmpty() && date(due) < today()','status == "skip"'
    ].map(filter=>'  - type: table\n    filters: '+JSON.stringify(filter)+'\n    order: [file.name, title, file.tags]\n').join('');
    data['a.md']='---\ndue: 2026-12-01\nkey: status\nstatus: open\ntitle: A\nunused: 1\nextra: 2\n---\n';
    data['b.md']='---\ndue: null\ntitle: B\n---\n';
    data['c.md']='---\nstatus: done\n---\n'+'x'.repeat(8193);
    const db=await open(data);
    t.after(()=>db.close?.());
    const execute=(index,extra)=>db.executeBase(path,{...opts,index,timezone:'UTC',candidate_scan:true,
      'x-blood-scan':true,window:{offset:0,limit:1},...extra});
    await assert.rejects(async()=>execute(0),/typed_empty_property_unqualified/);
    assert.equal((await execute(1)).matched,0);
    assert.equal((await execute(2))['x-blood-scan'].projected,0);
    assert.equal((await execute(3)).rows[0].cells[1].value,'A');
    await assert.rejects(async()=>execute(4),/typed_empty_property_unqualified/);
    assert.deepEqual((await execute(5))['x-blood-scan'],{tested:3,skipped:3,projected:0});
    if(name==='cold')return;
    await db.sync({'b.md':null,'c.md':null});
    const first=await execute(4);
    assert.equal(first.matched,1);
    const earlier=await execute(4,{clock:'2026-12-01T01:00:00Z'});
    assert.equal(earlier.matched,0);
    assert.equal(earlier['x-blood-scan'].skipped,2);
  });
}
test('both CLI hosts support --candidates for windowed views',()=>{
  const all=new Collection(wasm,files).executeBase(path,{...opts,window:{offset:0,limit:1}});
  const commands=[[executable,[]]];
  if(!process.env.MDBASE_DEV)commands.push([process.execPath,['bin/mdbase-blood.mjs']]);
  for(const [cmd,prefix] of commands){
    const result=spawnSync(cmd,[...prefix,'-C','examples/bases','base',path,'--clock',opts.clock,
      '--property-types',JSON.stringify(opts.property_types),'--limit','1','--candidates'],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),all);
  }
});
