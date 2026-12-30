// Replay a stable set of public workflow edits, events and provider calls on
// all three implementations. Compare complete portable values across bridges.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {wasmEngine,nativeEngine} from 'mdbase-blood/node';
import {createInteropProfile} from 'mdbase-blood/interop';
import {createWorkflowRuntime} from 'mdbase-blood/workflow';
import {completed,review,workflow,policy,identity} from '../examples/fieldwork.mjs';

const path=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const base='../'+execFileSync('scripts/spec-source',{encoding:'utf8'}).trim()+'/packages/';
const reference=await import(base+'interop/dist/index.js');
const contracts=await import(base+'runtime-contracts/dist/index.js');
const executor=await import(base+'runtime-executor/dist/index.js');
const now=()=>new Date('2026-09-03T12:00:00.000Z');
const toWire=value=>JSON.parse(JSON.stringify(value));
const clone=structuredClone;
const expr=$expr=>({$expr});

async function replay(api,rt,isBlood){
  let sequence=0;
  const invocations=[],rows=[];
  const hub=new api.InMemoryInteropBridge({now,idFactory:prefix=>prefix+'-'+(++sequence),
    authorize:()=>true,authorizationContext:()=> 'urn:local:allowed',
    onInvocation:inv=>{invocations.push(inv);}});
  const s=hub.connect(identity('source')),client=hub.connect(identity('worker'));
  const p=hub.connect({...identity('survey'),instance_id:'one'});
  const inert=hub.connect(identity('alternate'));
  const provided={...review,version:'1.3.0'};
  const register=(provider,artifact)=>provider.registerActionProvider({
    declaration_id:'tasks-'+artifact.version,handlers:[{contract:artifact,
      handler_id:'save',idempotency:{mode:artifact.behavior.idempotency==='none'?'none':'request'},
      handler:async({title,task})=>{
        if(title==='refuse')throw new api.ActionHandlerError('rejected',{code:'request_rejected',message:'Refused'});
        return {path:task.replace('.md','.review.md'),revision:title};
      }}]});
  const contract={id:completed.id,version:completed.version};
  await s.registerEventSource({declaration_id:'completed',contracts:[{contract:completed}]});
  await register(p,review);
  await register(p,provided);
  const fire=async(i,title)=> (await s.publishEvent({contract,id:'evt-'+i,time:now().toISOString(),
    subject:'urn:tasks:'+i,correlation_id:'trace-'+i,data:{task:'Survey/'+i+'.md',title,revision:'r-'+i}})).event;
  const exec=async(event,w,pol=policy,run_id)=>{
    const bridge=hub.describe();
    const input={workflow:w,policy:pol,trigger_id:'completed',event,bridge,client,run_id};
    const preflight=await rt.preflightWorkflow(w,bridge,pol);
    const admit=await rt.admitWorkflow(input);
    assert.ok(preflight.valid&&admit.valid,JSON.stringify({preflight,admit}).slice(0,460));
    const output=await rt.executeRuntimeEvent(input);
    rows.push(preflight,admit,output);
    return output;
  };
  rows.push(rt.validateRuntimeRecord(workflow),rt.validateRuntimeRecord(policy),
    rt.validateRuntimeRecord({...workflow,'x-local':{zero:0.005,ids:['π','🦆']}}),
    rt.validateRuntimeRecord({type:'unsupported'}),rt.validateRuntimeRecord(null));
  for(let i=0;i<10;i++){
    const w=clone(workflow);
    const [step]=w.steps;
    w.vars={heading:expr('event.data.title'),number:i,meta:{region:'EU',flags:[true,false]}};
    step.input.title=expr('vars.heading');
    if(i%2)step.action.version='1.0.0';
    if(i%3===0)step.provider={instance_id:'one'};
    const event=await fire(i,'Map π '+i);
    const trigger=w.triggers[0];
    trigger.if=expr('vars.number >= 0 && event.type == "survey.task.completed"');
    if(i>1)w.steps.push({...step,id:'second',if:expr('steps.review.status == "succeeded" && vars.meta.flags[0]'),
      input:{task:expr('steps.review.output.path'),title:expr('vars.heading + " again"')}});
    if(i%2)w.steps.push({...step,id:'omit',if:expr('vars.meta.flags[1]')});
    const pol=clone(policy);
    pol.grants[0].providers=[{implementation:'survey.local'}];
    const result=await exec(event,w,pol,'work-'+i);
    assert.equal(result.status,'succeeded',JSON.stringify(result.diagnostics));
    if(i<2)assert.deepEqual(await exec(event,w,pol,'work-'+i),result);
  }
  const event=await fire('skip','skip');
  const w=clone(workflow);
  w.triggers[0].if=expr('false');
  assert.equal((await exec(event,w)).status,'skipped');
  for(const mode of ['stop','continue']){
    const copy=clone(workflow);
    copy.run={on_error:mode};
    const [step]=copy.steps;
    copy.steps.push({...step,id:'recover',if:expr('steps.review.status == "failed"'),
      input:{task:'repair.md',title:'repair'}});
    const result=await exec(await fire('failure-'+mode,'refuse'),copy);
    assert.equal(result.status,'failed');
    assert.equal(result.steps.length,mode==='stop'?1:2);
  }
  for(const sample of [
    {...workflow,enabled:false},
    {...workflow,steps:[...workflow.steps,...workflow.steps]},
    {...workflow,steps:[{...workflow.steps[0],provider:{application:'absent'}}]},
    {...workflow,steps:[{...workflow.steps[0],action:{id:review.id,version:'^2.0.0'}}]},
  ]) {
    const result=await rt.preflightWorkflow(sample,hub.describe(),policy);
    assert.equal(result.valid,false);
    rows.push(result.diagnostics.map(d=>d.code));
  }
  const locked=clone(policy);
  locked.grants[0].actions=[{id:review.id,version:'1.0.0'}];
  const check=await rt.preflightWorkflow(workflow,hub.describe(),locked);
  // The pinned reference checks overlapping ranges. A decision in Blood
  // uses the actual selected version. Assert both sides of this difference.
  assert.equal(check.valid,!isBlood,JSON.stringify(check.diagnostics));
  if(isBlood)assert.equal(check.diagnostics[0].code,'capability_denied');
  else assert.equal(check.plan.steps[0].contract.version,'1.3.0');
  await register(inert,provided);
  const preferred={...policy,provider_selections:[{contract:workflow.steps[0].action,selector:{application:'alternate'}}]};
  const selected=await exec(await fire('preferred','selected'),workflow,preferred);
  assert.equal(selected.steps[0].outcome.provider.application,'alternate');
  await register(p,{...review,version:'2.0.0',behavior:{idempotency:'none'}});
  const once=clone(workflow);
  once.steps[0].action.version='2.0.0';
  assert.equal((await exec(await fire('once','One'),once)).status,'succeeded');
  await hub.dispose();
  return toWire({rows,invocations});
}

const expected=await replay(reference,{...contracts,...executor},false);
for(const [kind,engine] of [['native',nativeEngine(path)],['wasm',await wasmEngine(readFileSync(path+'.wasm'))]]){
  const got=await replay(createInteropProfile(engine),createWorkflowRuntime(engine),true);
  assert.deepEqual(got,expected);
  console.log(kind,got.rows.length,'workflow results and',got.invocations.length,
    'actual invocations match, policy on an ungranted selected version refused');
}
