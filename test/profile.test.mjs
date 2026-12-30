import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadEngine} from 'mdbase-blood/node';
import {createInteropProfile,ActionHandlerError,InteropError} from 'mdbase-blood/interop';
import {completed,review} from '../examples/fieldwork.mjs';

const who=app=>({application:app,implementation:app+'.test',version:'1.0.0'});
const event={contract:{id:completed.id,version:completed.version},data:{title:'A',task:'A.md',revision:'8'}};
const call={contract:{id:review.id,version:'^1.0.0'},input:{title:'A',task:'A.md'},idempotency_key:'work',request_id:'test'};
const answer={path:'review.md',revision:'1'};
const start=Date.parse('2026-01-01T00:00:00.000Z');
const error=code=>e=>e instanceof InteropError&&e.code===code;
const definition=(handler,options={})=>({handler,contract:review,handler_id:'run',cancellation:'cooperative',
  idempotency:{mode:'request',retention_seconds:2},...options});
const provide=(provider,handler,options={})=>provider.registerActionProvider({
  declaration_id:'execute',handlers:[definition(handler,options)]});
const register=client=>client.registerEventSource({declaration_id:'events',contracts:[{contract:completed}]});

for(const backend of ['native','wasm']){
  const api=createInteropProfile(await loadEngine(backend));
  const setup=(t,options={})=>{
    const bridge=new api.InMemoryInteropBridge({authorize:()=>true,now:()=>new Date(start),...options});
    t.after(()=>bridge.dispose());
    const caller=bridge.connect(who('caller')),provider=bridge.connect(who('provider'));
    return {bridge,caller,provider};
  };
  test(backend+' profile refuses roles by default and gives registers independent lifetimes',async t=>{
    const {bridge,caller}=setup(t,{authorize:undefined});
    await assert.rejects(register(caller),error('unauthorized'));
    assert.equal(bridge.describe().contracts.length,0);
    assert.throws(()=>bridge.connect(who('bad name')),error('request_rejected'));
    await caller.dispose();
    await caller.dispose();
    await assert.rejects(register(caller),error('transport_unavailable'));
    await bridge.dispose();
    assert.throws(()=>bridge.describe(),error('transport_unavailable'));
  });
  test(backend+' profile registration rolls back all artifacts and handlers after a bad binding',async t=>{
    const {bridge,provider}=setup(t);
    const second={...review,id:'survey.other',provider_schema:{dialect:'json-schema-2020-12',value:{required:['region']}}};
    await assert.rejects(provider.registerActionProvider({declaration_id:'multiple',handlers:[
      definition(()=>answer),definition(()=>answer,{contract:second,handler_id:'other'})]}),error('request_rejected'));
    assert.deepEqual(bridge.describe().contracts,[]);
    const handle=await provide(provider,()=>answer);
    handle.declaration.handlers[0].resolved.id='forged';
    const exposed=bridge.describe();
    exposed.contracts[0].artifact.behavior.idempotency='none';
    assert.equal(bridge.describe().action_providers[0].handlers[0].resolved.id,review.id);
    assert.equal(bridge.describe().contracts[0].artifact.behavior.idempotency,'required');
    await handle.dispose();
    const replacement=await provide(provider,()=>answer);
    await handle.dispose();
    assert.equal(bridge.describe().action_providers.length,1);
    await replacement.dispose();
  });
  test(backend+' profile checks subscription permission at delivery and forgets only retired event evidence',async t=>{
    let receive=false;
    const seen=[],errors=[];
    const {provider,caller}=setup(t,{recentEventLimit:1,
      authorize:({operation,contract})=>operation!=='subscribe_event'||!contract.digest||receive,
      onDiagnostic:e=>errors.push(e.code)});
    const watch=await caller.subscribeEvents({contract:event.contract},packet=>seen.push(packet.data.title));
    await caller.subscribeEvents({contract:event.contract},()=>{throw Error('private');});
    await register(provider);
    const first={...event,id:'1'};
    assert.equal((await provider.publishEvent(first)).deliveries,0);
    receive=true;
    assert.equal((await provider.publishEvent(first)).duplicate,true);
    await assert.rejects(provider.publishEvent({...first,data:{...event.data,title:'stale'}}),error('contract_digest_conflict'));
    assert.equal((await provider.publishEvent({...first,id:'2'})).deliveries,1);
    assert.equal((await provider.publishEvent(first)).duplicate,false);
    await watch.dispose();
    assert.equal((await provider.publishEvent({...first,id:'3'})).deliveries,0);
    assert.deepEqual(seen,['A','A']);
    assert.deepEqual(errors,['event_consumer_failed','event_consumer_failed','event_consumer_failed']);
  });
  test(backend+' profile omits no invalid data and consumes no event ID when a payload is rejected',async t=>{
    const {provider}=setup(t,{transport:{max_payload_bytes:1050}});
    await register(provider);
    const cycle={};cycle.self=cycle;
    const bad=[undefined,()=>{},Symbol(),NaN,Infinity,-Infinity,'\uD800',1n,Date.now()+Number.MAX_SAFE_INTEGER,
      new Date(),new Map(),Array(2),cycle];
    for(const data of bad)await assert.rejects(provider.publishEvent({...event,data}),error('invalid_event_data'));
    await assert.rejects(provider.publishEvent({...event,extensions:{subject:'x'}}),error('request_rejected'));
    await assert.rejects(provider.publishEvent({...event,extensions:{'not-valid':true}}),error('invalid_event_data'));
    const id='evt1';
    await assert.rejects(provider.publishEvent({...event,id,data:{...event.data,title:'😎'.repeat(300)}}),
      error('unsupported_transport_capability'));
    assert.equal((await provider.publishEvent({...event,id})).duplicate,false);
  });
  test(backend+' profile preserves admission data and isolates duplicate callers across an async policy hook',async t=>{
    const pause=Promise.withResolvers(),arrived=Promise.withResolvers();
    const {bridge,provider,caller}=setup(t,{async authorize({operation}){
      if(operation==='invoke_action'){arrived.resolve();await pause.promise;}
      return true;
    }});
    const invocations=[];
    await provide(provider,(input,ctx)=>{invocations.push(ctx.invocation);return {...answer,path:input.title};});
    const spec=structuredClone(call);
    const first=caller.invokeAction(spec);
    await arrived.promise;
    spec.input.title='modified';
    const duplicate=caller.invokeAction(call);
    pause.resolve();
    const values=await Promise.all([first,duplicate]);
    assert.deepEqual(values[0],values[1]);
    assert.equal(invocations.length,1);
    assert.equal(values[0].output.path,'A');
    values[0].output.path='corrupted';
    assert.equal(values[1].output.path,'A');
    assert.equal((await caller.invokeAction(call)).output.path,'A');
    await assert.rejects(caller.invokeAction({...call,subject:'urn:changed'}),error('request_rejected'));
    const other=bridge.connect(who('caller'));
    await assert.rejects(other.invokeAction(call),error('unauthorized'));
    await assert.rejects(other.cancelAction('test'),error('unauthorized'));
  });
  test(backend+' profile drops stale authorizations even if an identical provider re-registers',async t=>{
    const pause=Promise.withResolvers(),arrived=Promise.withResolvers();
    const {provider,caller}=setup(t,{async authorize({operation}){
      if(operation==='invoke_action'){arrived.resolve();await pause.promise;}
      return true;
    }});
    let calls=0;
    const handler=()=>{calls++;return answer;};
    const old=await provide(provider,handler);
    const first=caller.invokeAction(call);
    await arrived.promise;
    await old.dispose();
    await provide(provider,handler);
    pause.resolve();
    await assert.rejects(first,error('unauthorized'));
    assert.equal(calls,0);
  });
  test(backend+' profile caps active handlers and handles cooperative cancellation by caller',async t=>{
    const {bridge,provider,caller}=setup(t);
    const arrived=Promise.withResolvers();
    await provide(provider,async(_,{signal})=>{
      arrived.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return answer;
    },{max_concurrency:1});
    const first=caller.invokeAction(call);
    await arrived.promise;
    await assert.rejects(caller.invokeAction({...call,request_id:'other'}),error('request_rejected'));
    await assert.rejects(bridge.connect(who('other')).cancelAction('test'),error('unauthorized'));
    assert.equal(await caller.cancelAction('other'),null);
    const cancelled=await caller.cancelAction('test');
    assert.equal(cancelled.status,'cancelled');
    assert.deepEqual(await first,cancelled);
    assert.deepEqual(await caller.cancelAction('test'),cancelled);
  });
  test(backend+' profile expiry and capacity release completed IDs without evicting live work',async t=>{
    let clock=start,calls=0;
    const {provider,caller}=setup(t,{now:()=>new Date(clock),completedRequestLimit:1});
    await provide(provider,()=>({...answer,revision:String(++calls)}));
    const invoke=async id=>(await caller.invokeAction({...call,request_id:id})).output.revision;
    assert.equal(await invoke('one'),'1');
    clock+=1999;
    assert.equal(await invoke('one'),'1');
    clock+=1;
    assert.equal(await invoke('one'),'2');
    assert.equal(await invoke('two'),'3');
    assert.equal(await invoke('one'),'4');
  });
  test(backend+' profile unload settles uncooperative work and a late callback does not overwrite it',async t=>{
    const {provider,caller}=setup(t);
    const arrived=Promise.withResolvers(),finish=Promise.withResolvers();
    const handle=await provide(provider,()=>{arrived.resolve();return finish.promise;},{cancellation:'none'});
    const pending=caller.invokeAction(call);
    await arrived.promise;
    await assert.rejects(caller.cancelAction('test'),error('cancellation_unsupported'));
    await handle.dispose();
    const abandoned=await pending;
    assert.equal(abandoned.status,'outcome_indeterminate');
    finish.resolve(answer);
    assert.deepEqual(await caller.invokeAction(call),abandoned);
  });
  test(backend+' profile restricts portable provider errors and output size',async t=>{
    const {provider,caller}=setup(t,{transport:{max_payload_bytes:1300}});
    const typed={...review,error_schema:{dialect:'json-schema-2020-12',value:{required:['public']}}};
    await provide(provider,({title})=>{
      if(title==='invalid')return new Date();
      if(title==='big')return {...answer,path:'🐦'.repeat(400)};
      if(title==='stack')throw Error('secret');
      throw new ActionHandlerError('rejected',{code:'request_rejected',message:'refused',details:{[title]:true}});
    },{contract:typed});
    for(const [title,code] of [['invalid','invalid_action_output'],['big','unsupported_transport_capability'],
      ['stack','handler_failure'],['private','handler_failure'],['public','request_rejected']]){
      const result=await caller.invokeAction({...call,input:{...call.input,title},request_id:title});
      assert.equal(result.error.code,code,title);
      assert.doesNotMatch(JSON.stringify(result),/secret|private":true/);
    }
  });
}
