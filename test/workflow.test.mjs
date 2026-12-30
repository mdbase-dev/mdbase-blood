import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {wasmEngine,nativeEngine} from 'mdbase-blood/node';
import {RuntimeStore} from 'mdbase-blood/runtime';
import {fixture,assertOK,claim} from './runtime-fixture.mjs';
import {createWorkflowRuntime} from 'mdbase-blood/workflow';
import {createInteropProfile,ActionHandlerError} from 'mdbase-blood/interop';
import {completed,review,identity,workflow,policy,fieldwork} from '../examples/fieldwork.mjs';

const path=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const cases=[['native',nativeEngine(path)],['wasm',await wasmEngine(readFileSync(path+'.wasm'))]];
const clone=structuredClone;
function issue(result,code) {
  assert.equal(result.valid,false,JSON.stringify(result).slice(0,340));
  assert.equal(result.diagnostics[0]?.code,code,JSON.stringify(result.diagnostics).slice(0,340));
}
for(const [backend,engine] of cases) {
  const {InMemoryInteropBridge}=createInteropProfile(engine);
  const api=createWorkflowRuntime(engine);
  const {validateRuntimeRecord,preflightWorkflow,admitWorkflow,executeRuntimeEvent:execute}=api;
  const setup=async(t,{options={},contract=review,handler,mode='request'}={})=>{
    const hub=new InMemoryInteropBridge({authorize:()=>true,...options});
    t.after(()=>hub.dispose());
    const client=hub.connect(identity('executor')),source=hub.connect(identity('source'));
    const provider=hub.connect(identity('review'));
    const peer=hub.connect(identity('peer'));
    const app=fieldwork(engine),calls=[];
    await source.registerEventSource({declaration_id:'source',contracts:[{contract:completed}]});
    const register=(target=provider,run=handler??app.followup)=>target.registerActionProvider({
      declaration_id:'actions',handlers:[{contract,handler_id:'review',idempotency:{mode},handler:(input,context)=>{
        calls.push({input,context});
        return run(input,context);
      }}]
    });
    const handle=await register();
    const {event}=await source.publishEvent({contract:{id:completed.id,version:completed.version},
      subject:'maps',data:app.complete(),correlation_id:'request-1'});
    const input={client,event,trigger_id:'completed',workflow:clone(workflow),policy:clone(policy),bridge:hub.describe()};
    return {hub,handle,register,app,input,peer,calls};
  };

  test(backend+' workflow record schemas are independent and catch nested extensions',()=>{
    assert.equal(Object.keys(api.getRuntimeRecordSchemas()).length,10);
    api.getRuntimeRecordSchemas().runtime_workflow.required=[];
    issue(validateRuntimeRecord({type:'runtime_workflow'}),'schema_required');
    issue(validateRuntimeRecord(17),'runtime_record_type_missing');
    issue(validateRuntimeRecord({type:'constructor'}),'runtime_record_type_unknown');
    issue(validateRuntimeRecord({type:'runtime_me'}),'runtime_record_type_unknown');
    const {type,...fields}=workflow;
    assert.equal(validateRuntimeRecord(fields,type).valid,true);
    assert.equal(validateRuntimeRecord({...workflow,'x-local':{extra:1}}).valid,true);
    const copy=clone(workflow);
    copy.steps[0].unexpected=false;
    const result=validateRuntimeRecord(copy);
    issue(result,'schema_additionalProperties');
    assert.equal(result.diagnostics[0].path,'/steps/0');
    assert.equal(result.diagnostics[0].details.additionalProperty,'unexpected');
  });
  test(backend+' snapshot binds the source, version, declaration, provider and data schema',async t=>{
    const {input,calls}=await setup(t);
    const plan=(await admitWorkflow(input)).plan;
    assert.equal(plan.event.source_declaration_digest,input.bridge.event_sources[0].declaration_digest);
    assert.equal(plan.steps[0].handler_id,'review');
    for(const [key,value,code] of [
      ['mdbaseimplementation','peer','event_source_unavailable'],
      ['mdbasecontractversion','2.0.0','event_contract_mismatch'],
      ['data',{task:'t'},'invalid_event_data'],
      ['time','never','invalid_event_data'],
      ['dataschema','urn:wrong','invalid_event_data'],
    ])issue(await execute({...input,event:{...input.event,[key]:value}}),code);
    const altered=clone(input.bridge);
    altered.action_providers[0].handlers[0].handler_id='replacement';
    issue(await admitWorkflow({...input,bridge:altered}),'no_provider');
    assert.equal(calls.length,0);
  });
  test(backend+' portable workflow handles nested variables, skipped actions and references to step outputs',async t=>{
    const {input,app,calls}=await setup(t);
    const w=input.workflow;
    w.vars={title:{$expr:'vars.box.heading[0]'},box:{heading:[{$expr:'vars["data"].title'}]},data:{$expr:'event.data'}};
    const step=w.steps[0];
    step.input.title={$expr:'vars.title'};
    w.steps.push({...step,id:'optout',if:{$expr:'steps.review.status != "succeeded"'}},
      {...step,id:'audit',if:{$expr:'steps.optout.status == "skipped" && steps.review.output.path == "Tasks/Review Print maps.md"'}});
    const result=await execute(input);
    assert.equal(result.status,'succeeded',JSON.stringify(result.diagnostics));
    assert.deepEqual(result.steps.map(x=>x.status),['succeeded','skipped','succeeded']);
    assert.equal(calls.length,2);
    assert.equal(calls[0].context.invocation.correlation_id,'request-1');
    assert.equal(calls[0].context.invocation.causation_id,input.event.id);
    assert.equal(calls[0].context.invocation.subject,'maps');
    assert.equal(calls[0].input.title,'Print maps');
    assert.deepEqual(await execute(input),result);
    assert.equal(calls.length,2);
    assert.deepEqual(app.db.query({where:'status == "open"'}).paths,['Tasks/Review Print maps.md']);
  });
  test(backend+' cycles, computed variable names, malformed late expressions and timers fail before any callback',async t=>{
    const {input,calls}=await setup(t);
    const w=input.workflow;
    w.vars={a:{$expr:'vars.b'},b:[{z:{$expr:'vars.a'}}]};
    issue(await execute(input),'workflow_variable_cycle');
    w.vars={x:{$expr:'vars[event.id]'}};
    issue(await execute(input),'dynamic_variable_dependency');
    delete w.vars;
    w.steps.push({...w.steps[0],id:'invalid',if:{$expr:'event.id == ('}});
    issue(await execute(input),'expression_compile_error');
    w.steps.pop();
    w.run={limits:{timeout:'3s'}};
    issue(await execute(input),'unsupported_runtime_policy');
    assert.equal(calls.length,0);
  });
  test(backend+' durable executor rejects cyclic variables and supports ordered evaluation before an iterator',t=>{
    const store=new RuntimeStore(':memory:',engine,'variables');
    t.after(()=>store.close());
    const {delivery,context,setup}=fixture();
    setup(store);
    const [w]=delivery.workflows;
    w.vars={a:{$expr:'vars.b'},b:{$expr:'vars.a'}};
    const before=store.snapshot();
    assert.equal(store.step(context,delivery).error.code,'workflow_variable_cycle');
    assert.deepEqual(store.snapshot(),before);
    w.vars={nested:{$expr:'vars.task + "!"'},task:{$expr:'event.data.items[0]'}};
    w.steps[0].input.value={$expr:'vars.nested + word'};
    const [id]=assertOK(store.step(context,delivery)).run_ids;
    const owner=claim(store,context,'worker',id);
    const next=assertOK(store.step(context,{op:'next',...owner}));
    assert.equal(next.dispatch.input.value,'alpha!alpha');
  });
test(backend+' capability checks use the exact action version, digest and selected provider',async t=>{
    const {input,calls}=await setup(t,{contract:{...review,version:'1.3.0'}});
    const [grant]=input.policy.grants;
    const [action]=input.bridge.action_providers[0].handlers;
    const exact=action.resolved;
    grant.actions=[{id:review.id,version:'1.0.0'}];
    issue(await execute(input),'capability_denied');
    grant.actions=[{...exact,digest:'sha256:'+'a'.repeat(64)}];
    issue(await execute(input),'capability_denied');
    grant.actions=[exact];
    grant.providers=[{implementation:'peer.local'}];
    issue(await execute(input),'capability_denied');
    grant.providers=[{application:'review'}];
    input.policy.grants.push({...clone(grant),mode:'deny'});
    issue(await execute(input),'capability_denied');
    input.policy.grants.reverse();
    issue(await execute(input),'capability_denied');
    input.policy.grants.shift();
    assert.equal(calls.length,0);
    assert.equal((await execute(input)).status,'succeeded');
    assert.equal(calls.length,1);
  });
  test(backend+' pinned selector resolves duplicate providers, explicit step wins over policy',async t=>{
    const {input,peer,register,hub}=await setup(t);
    await register(peer);
    input.bridge=hub.describe();
    issue(await admitWorkflow(input),'ambiguous_provider');
    const selector={application:'peer'};
    input.policy.provider_selections=[{contract:input.workflow.steps[0].action,selector}];
    assert.deepEqual((await admitWorkflow(input)).plan.steps[0].provider,peer.identity);
    input.workflow.steps[0].provider={application:'review'};
    assert.equal((await execute(input)).steps[0].outcome.provider.application,'review');
  });
  test(backend+' disposing then registering an identical declaration does not inherit the old pin',async t=>{
    const {handle,register,input,calls,hub}=await setup(t);
    const description=clone(input.bridge);
    assert.equal((await preflightWorkflow(input.workflow,description,input.policy)).valid,true);
    issue(await execute({...input,bridge:description}),'requested_provider_unavailable');
    await handle.dispose();
    await register();
    assert.deepEqual(hub.describe(),input.bridge);
    issue(await execute(input),'requested_provider_unavailable');
    assert.equal(calls.length,0);
    assert.equal((await execute({...input,bridge:hub.describe()})).status,'succeeded');
  });
  test(backend+' provider unloading during authorization cannot replace the pinned handler',async t=>{
    let swap;
    const {input,handle,register,calls}=await setup(t,{options:{authorizationContext:async()=>{await swap();}}});
    swap=async()=>{await handle.dispose();await register();};
    const result=await execute(input);
    assert.equal(result.status,'failed');
    assert.equal(calls.length,0);
  });
  test(backend+' re-read live permissions after suspension, do not retry a rejected action',async t=>{
    let live=policy;
    const {input,calls}=await setup(t,{options:{onInvocation:async()=>{live={...policy,enabled:false};}}});
    const result=await execute({...input,getPolicy:()=>live});
    issue(result,'capability_denied');
    assert.equal(result.steps[0].outcome.error.code,'capability_denied');
    assert.equal(calls.length,0);
    live=policy;
    assert.deepEqual(await execute(input),result);
    issue(await execute({...input,run_id:'other',getPolicy:()=>Promise.reject(Error('offline'))}),'capability_denied');
    assert.equal(calls.length,0);
  });
  test(backend+' do not cross a per-run quota, including after a handler rejection',async t=>{
    const handler=()=>{throw new ActionHandlerError('rejected',{code:'request_rejected',message:'closed'});};
    const {input,calls}=await setup(t,{handler});
    const w=input.workflow;
    w.steps.push({...w.steps[0],id:'other'});
    w.run={on_error:'continue'};
    input.policy.grants[0].max_calls_per_run=1;
    const result=await execute(input);
    assert.deepEqual(result.steps.map(s=>s.diagnostics[0].code),['request_rejected','capability_denied']);
    assert.equal(calls.length,1);
    input.policy.grants[0].max_records_per_run=1;
    issue(await execute({...input,run_id:'other'}),'unsupported_runtime_limit');
    assert.equal(calls.length,1);
  });
  test(backend+' a provider without request deduplication runs once and refuses repeat delivery',async t=>{
    const {input,calls}=await setup(t,{mode:'none',contract:{...review,behavior:{idempotency:'none'}}});
    assert.equal((await execute(input)).status,'succeeded');
    assert.equal(calls[0].context.invocation.idempotency_key,calls[0].context.invocation.request_id);
    issue(await execute(input),'request_rejected');
    assert.equal(calls.length,1);
  });
  test(backend+' a workflow snapshot and its bridge must come from one live runtime',async t=>{
    const a=await setup(t),b=await setup(t);
    assert.deepEqual(a.input.bridge,b.input.bridge);
    issue(await execute({...a.input,client:b.input.client}),'requested_provider_unavailable');
    a.input.bridge.transport.delivery=[];
    issue(await execute(a.input),'requested_provider_unavailable');
    assert.equal(a.calls.length+b.calls.length,0);
  });
}
