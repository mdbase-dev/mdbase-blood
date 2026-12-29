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
