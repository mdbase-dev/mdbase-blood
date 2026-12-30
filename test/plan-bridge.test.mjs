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

  test(name+' keeps raw planner observations separate from the storage writer',()=>{
    const view={...state,ids:{lake:'Lake.md'},files:{...state.files,'Lake.md':'Camp\n'}};
    const raw=[{op:'document',id:'lake',base:{path:'Lake.md',document:'Camp\n'},
      new:{path:'mdbase.yaml',document:'Not a configuration\n'}},
      {op:'file_put',id:'lake',path:'lake.png',content:{...demote.content,size:23}}];
    for(const op of raw){
      const draft=request([op],view);
      const [proposed,history,local,synced]=engine.batch([draft,
        {op:'record_history',state:view,mutations:[draft.mutation]},
        ...['local','synced'].map(policy=>({op:'record_writes',policy,state:view,mutations:[draft.mutation]}))]);
      assert.equal(proposed.valid,true,JSON.stringify(proposed));
      assert.equal(proposed.plan.effects[0].kind,op.op==='document'?'put_record':'put_file');
      for(const refused of [history,local,synced]){
        assert.equal(refused.valid,false);
        assert(!('state' in refused));
      }
    }
  });

  test(name+' attributes malformed operations before checking state and preserves writer depth limits',()=>{
    const empty=run(request([]));
    assert.equal(empty.error.code,'invalid_request');
    assert.equal(empty.error.reason,'empty_mutation');
    assert(!('op_index' in empty));
    const mixed=run(request([{op:'delete',id:'bad'},
      {op:'create',id:'bad',path:'../x.md',document:'x',body:'y'}]));
    assert.equal(mixed.op_index,1);
    assert.equal(mixed.error.reason,'path_traversal');
    const view={...state,ids:{lake:'Lake.md'},files:{...state.files,'Lake.md':'Camp\n'}};
    const nested=n=>run(request([{op:'update',id:'lake',patch:{
      xs:Array.from({length:n}).reduce(v=>[v],1),
    }}],view));
    assert.equal(nested(49).valid,true);
    for(const n of [50,63,64]){
      const draft=nested(n);
      assert.equal(draft.error.code,'invalid_request');
      assert.equal(draft.error.reason,'invalid_request');
      assert.equal(draft.op_index,0);
    }
    assert.equal(nested(65).error.reason,'nesting');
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
    const invalid=run({...request([{op:'delete',id:'trip'},{op:'delete',id:'other'}],view),focused:true});
    assert(!('plan' in invalid || 'protocol' in invalid));
  });

  test(name+' resolves possible backlinks twice, including shadows, explicit paths and stable IDs',()=>{
    const files={
      'mdbase.yaml':'spec_version: 0.3.0\nsettings: {id_field: uid}\n',
      'Lake/Camp.md':'---\nuid: camp-one\n---\nHistory\n',
      'Lake/Guide.md':'[[Camp]] [[camp-one]] [Map](Camp.md) [[Elsewhere]]\n',
      'Town/Camp.md':'Other camp\n',
      'Town/Guide.md':'[[Camp]]\n',
      'Hill/Base.md':'Another base\n',
      'Elsewhere.md':'More notes\n',
      'Unrelated.md':'No links\n',
    };
    const ids={camp:'Lake/Camp.md',lake:'Lake/Guide.md',other:'Town/Camp.md',town:'Town/Guide.md',
      shadow:'Hill/Base.md',elsewhere:'Elsewhere.md',extra:'Unrelated.md'};
    const subset=(...names)=>({files:Object.fromEntries(['mdbase.yaml',...names.map(n=>ids[n])].map(p=>[p,files[p]])),
      ids:Object.fromEntries(names.map(n=>[n,ids[n]])),pinned_roles:true});
    for(const change of [
      {op:'rename',id:'camp',from:ids.camp,to:'New/Base.md',update_refs:true},
      {op:'rename',id:'camp',from:ids.camp,to:'New/Base.md',update_refs:false},
      {op:'delete',id:'camp'},
    ]){
      const q={...request([change],subset('camp')),focused:true};
      const initial=run(q);
      assert.deepEqual(initial,{protocol,need:'referrers',coverage:['i:camp-one','n:camp']});
      const inbound={keys:initial.coverage,ids:['lake','town','extra']};
      const next=run({...q,inbound,state:subset('camp',...inbound.ids)});
      assert.equal(next.need,'candidates');
      assert(next.coverage.links.includes('i:camp-one'));
      assert(next.coverage.links.includes('n:camp'));
      assert(next.coverage.paths.includes('lake/camp.md'));
      const candidates=subset('camp',...inbound.ids,'other','shadow','elsewhere');
      const result=run({...q,inbound,state:candidates,coverage:next.coverage});
      assert.equal(result.valid,true,JSON.stringify(result));
      assert.deepEqual(result,run({...q,focused:false,state:{ids,files,pinned_roles:true}}));
      const plan=result.plan;
      assert(!plan.effects.some(e=>e.id==='town'));
      if(change.update_refs){
        const edited=plan.effects.find(e=>e.id==='lake');
        assert.match(edited.document,/\[\[New\/Base\]\] \[\[camp-one\]\] \[Map\]\(\.\.\/New\/Base.md\)/);
      }else{
        assert.equal(plan.details.broken_links.length,change.op==='delete'?3:2);
      }
    }
  });

  test(name+' separates typed rejection reasons, details and recovery notes',()=>{
    const snapshot={...state,files:{...state.files,'Trail.md':'walking\n'},ids:{trip:'Trail.md'}};
    const create=request([{op:'create',id:'copy',path:'Trail.md'}],snapshot);
    const occupied=run(create);
    assert.equal(occupied.valid,false);
    assert.equal(occupied.error.reason,'path_taken');
    assert.deepEqual(occupied.error.details,{path:'Trail.md'});
    assert.equal(occupied.op_index,0);
    assert.match(occupied.error.message,/Trail\.md/);
    const recovered=run({...create,mutation:{...create.mutation,stage:'resurrect'}});
    assert.equal(recovered.valid,true);
    const [issue]=recovered.plan.details.issues;
    assert.equal(issue.code,'record_renamed');
    assert.equal(issue.tier,'request');
    assert.deepEqual(issue.details,{from:'Trail.md',path:'Trail (2).md'});
    assert.equal(issue.details.path,recovered.plan.effects[0].path);
    assert(issue.message.includes('Trail.md')&&issue.message.includes('Trail (2).md'));
    const stale=run(request([{op:'update',id:'trip',if_revision:'sha256:'+'0'.repeat(64),body:'new'}],snapshot));
    assert.equal(stale.error.reason,'revision');
    assert.match(stale.error.message,/record changed/);
    assert.match(stale.error.details.revision,/^sha256:[a-f0-9]{64}$/);
    const missing=run(request([{op:'update',id:'trip',body:'after',body_base:'sha256:'+'0'.repeat(64)}],snapshot));
    assert.equal(missing.error.reason,'body_base_unavailable');
    assert.deepEqual(missing.error.details,{reason:'body_base_unavailable'});
  });

  test(name+' explains diagnostics without exposing the body or the value being edited',()=>{
    const body='This is deliberately a secret';
    const invalid={op:'create',id:'new',path:'Notes.md',type:'unregistered',body};
    const ordinary=run(request([invalid]));
    assert.equal(ordinary.error.reason,'unknown_type');
    assert(ordinary.error.message.includes('unregistered'));
    assert(!ordinary.error.message.includes(body));
    const recovery=request([invalid]);
    recovery.mutation.stage='resurrect';
    const [skipped]=run(recovery).plan.details.issues;
    assert.equal(skipped.code,'resurrect_skipped');
    assert(skipped.message.includes('op 0')&&skipped.message.includes('unregistered'));
    assert(!skipped.message.includes(body));
    const edit=run(request([{op:'update',id:'new',patch:{message:body},unset:['message']}]));
    assert.match(edit.error.message,/message.*patched.*unset/);
    assert(!edit.error.message.includes(body));
    const first={op:'create',id:'one',path:'First.md'};
    const path=run(request([first,{...first,path:'FIRST.md'}]));
    const id=run(request([first,{...first,path:'Second.md'}]));
    assert.equal(path.error.reason,id.error.reason);
    assert.match(path.error.message,/one path/);
    assert.match(id.error.message,/one record/);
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
