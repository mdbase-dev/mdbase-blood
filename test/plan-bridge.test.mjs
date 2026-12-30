import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine,parse} from '../lib/node.mjs';

const sample=parse(readFileSync('examples/files.json','utf8'));
const [settings,put,,,demote]=sample.mutations.map(x=>x.ops[0]);
const protocol='mdbase-blood/plan/1';
const exe=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const config='spec_version: 0.3.0\nsettings: {exclude: ["temp/**"]}\n';
const state={files:{'mdbase.yaml':config},ids:{},inclusion:settings.settings,pinned_roles:true};
const request=(ops,view=state)=>({op:'plan_mutation',protocol,state:view,
  mutation:{source:'api',stage:'submit',ops,clock_ms:42}});
for(const [name,engine] of [['native',nativeEngine(exe)],['wasm',await wasmEngine(readFileSync(exe+'.wasm'))]]){
  const run=input=>engine.batch([input])[0];

  test(name+' checks configured and built-in exclusions before installing files',()=>{
    const good={...put,path:'outside/map.png'};
    const file=run(request([good]));
    assert.equal(file.valid,true,JSON.stringify(file.error));
    assert.equal(file.plan.effects[0].path,good.path);
    for(const dir of ['.hidden','a/.hidden','node_modules','temp','a/node_modules']){
      const reply=run(request([good,{...put,id:'second',path:dir+'/a.png'}]));
      assert.equal(reply.protocol,protocol);
      assert.equal(reply.error.code,'invalid_request');
      assert.equal(reply.error.reason,'not_a_file_path');
      assert.equal(reply.op_index,1);
      assert(!('plan' in reply));
      assert.deepEqual(run(request([good])),file);
    }
  });

  test(name+' trusts the role of a typed old object only within planning',()=>{
    const prior={...demote.content,size:3};
    const objects={walk:{kind:'unindexed_markdown',path:'Trail.md',content:prior}};
    const observed={...state,objects};
    const [host,archive]=engine.batch([
      request([{op:'file_delete',id:'walk'}],observed),
      {op:'record_history',state:observed,mutations:[]},
    ]);
    assert.equal(host.valid,true,JSON.stringify(host.error));
    assert.equal(host.plan.effects[0].kind,'remove_file');
    assert.equal(archive.valid,false);
    assert.equal(archive.error.details.reason,'not_oversized');
    const tooSmall=run(request([{op:'unindexed_markdown_put',id:'walk',path:'Trail.md',content:prior}]));
    assert.equal(tooSmall.error.reason,'not_oversized');
  });

  test(name+' requests the exact link probes and new unique values before deciding',()=>{
    const view={ids:{trip:'Trail.md'},pinned_roles:true,files:{
      'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {id_field: uid}\n',
      '_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8'),
      'Trail.md':'---\ntype: task\nstatus: open\ntitle: Old\n---\n[[Camp]] and [Maps](Maps.md).\n',
    }};
    const q={...request([{id:'trip',op:'update',patch:{title:'New'}}],view),focused:true};
    const needed=run(q);
    assert.deepEqual(needed,{protocol,need:'candidates',coverage:{
      links:['n:camp','i:Camp'],paths:['maps.md'],values:[{field:'title',value:'New'}],
    }});
    // A coverage list for a different draft cannot certify this one.
    assert.deepEqual(run({...q,coverage:{...needed.coverage,values:[]}}),needed);
    const bare=run({...q,coverage:needed.coverage});
    assert.deepEqual(bare,run({...q,focused:false}));
    assert.equal(bare.valid,true);
    const more={...view,ids:{...view.ids,camp:'Camp.md',maps:'Maps.md',other:'Other.md'},files:{
      ...view.files,'Camp.md':'Camp','Maps.md':'Map','Other.md':'---\ntitle: New\ntype: task\nstatus: open\n---\n',
    }};
    const clash=run({...q,state:more,coverage:needed.coverage});
    assert.equal(clash.valid,false);
    assert.equal(clash.error.reason,'duplicate_value');
    assert.deepEqual(clash.error.details.paths,['Other.md']);
    assert.deepEqual(clash,run({...q,state:more,focused:false}));
    const change=request([{id:'trip',op:'update',patch:{status:'done'}}],view);
    change.mutation.stage='head';
    const result=run({...change,focused:true});
    assert.equal(result.valid,true);
    assert.deepEqual(result,run(change));
    const invalid=run({...request([{op:'delete',id:'trip'}],view),focused:true});
    assert(!('plan' in invalid || 'protocol' in invalid));
  });

  test(name+' separates typed rejection reasons, details and recovery notes',()=>{
    const snapshot={...state,files:{...state.files,'Trail.md':'walking\n'},ids:{trip:'Trail.md'}};
    const create=request([{op:'create',id:'copy',path:'Trail.md'}],snapshot);
    const occupied=run(create);
    assert.equal(occupied.valid,false);
    assert.equal(occupied.error.reason,'path_taken');
    assert.deepEqual(occupied.error.details,{path:'Trail.md'});
    assert.equal(occupied.op_index,0);
    const recovered=run({...create,mutation:{...create.mutation,stage:'resurrect'}});
    assert.equal(recovered.valid,true);
    const [issue]=recovered.plan.details.issues;
    assert.equal(issue.code,'record_renamed');
    assert.equal(issue.tier,'request');
    assert.deepEqual(issue.details,{from:'Trail.md',path:'Trail (2).md'});
    assert.equal(issue.details.path,recovered.plan.effects[0].path);
    const stale=run(request([{op:'update',id:'trip',if_revision:'sha256:'+'0'.repeat(64),body:'new'}],snapshot));
    assert.equal(stale.error.reason,'revision');
    assert.match(stale.error.details.revision,/^sha256:[a-f0-9]{64}$/);
    const missing=run(request([{op:'update',id:'trip',body:'after',body_base:'sha256:'+'0'.repeat(64)}],snapshot));
    assert.equal(missing.error.reason,'body_base_unavailable');
    assert.deepEqual(missing.error.details,{reason:'body_base_unavailable'});
  });

  test(name+' attributes a broken staged catalog to the operation that needs it',()=>{
    const staged=run(request([
      {op:'resource_put',path:'mdbase.yaml',document:'bad'},
      {op:'create',id:'trip',path:'Trail.md'},
      {op:'resource_put',path:'_types/x.md',document:'invalid'},
    ]));
    assert.equal(staged.error.code,'collection_invalid');
    assert.equal(staged.op_index,1);
    assert.equal(staged.issues[0].code,'invalid_config');
    assert.equal(staged.issues[0].tier,'request');
    assert.equal(staged.issues[0].path,'mdbase.yaml');
    assert(!('plan' in staged));
  });

  test(name+' separates an inconsistent view from a refused operation',()=>{
    const bad=run(request([put],{...state,ids:{lost:'lost.md'}}));
    assert.equal(bad.input_error,true);
    assert(!('plan' in bad||'protocol' in bad));
    const wrong=run({...request([put]),protocol:'mdbase-blood/plan/2'});
    assert(!('protocol' in wrong||'plan' in wrong));
    const missing=run(request([{op:'update',id:'lost',patch:{status:'ok'}}]));
    assert.equal(missing.protocol,protocol);
    assert.equal(missing.op_index,0);
    assert.equal(missing.error.code,'not_found');
  });
}
