import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadEngine} from 'mdbase-blood/node';
import {InteropBridge} from 'mdbase-blood/interop';
import {identity,completed,review,run} from '../examples/fieldwork.mjs';

const intent={request_id:'r-1',idempotency_key:'survey-1'};
const data={task:'A.md',title:'A'};
const output={path:'Review.md',revision:'1'};
const ref={id:review.id,version:'^1.0.0'};
const echo={idempotency:'request',cancellation:'cooperative'};

function setup(engine){
  const bridge=new InteropBridge(engine,{scope:'test',now:()=> '2026-12-28T03:04:05Z'});
  const client=(id,...roles)=>bridge.connect(id,{identity:identity(id),
    allow:Object.fromEntries(roles.map(k=>[k,true]))});
  return {bridge,client,caller:client('caller','invoke'),
    provider:client('provider','register_contract','register_provider')};
}
for(const backend of ['wasm','native']){
  const engine=await loadEngine(backend);
  test(backend+' fieldwork example creates just one follow-up',async()=>{
    assert.deepEqual(await run(engine),{completed:'Tasks/Print maps.md',created:'Tasks/Review Print maps.md',
      duplicate:true,open:['Tasks/Review Print maps.md']});
  });

  test(backend+' a client cannot borrow roles or install a partial declaration',async()=>{
    const {bridge,caller,provider,client}=setup(engine);
    const id='limited';
    const options={identity:identity(id),allow:{register_contract:true,register_source:[review.id]}};
    const limited=bridge.connect(id,options);
    options.allow.register_source.push(completed.id);
    assert.throws(()=>limited.source(completed,{id:'feed',source:'urn:sample'}),{code:'unauthorized'});
    assert.deepEqual(bridge.inspect().contracts,{});
    const errors=client('client','register_contract');
    assert.throws(()=>errors.register([completed,{...completed,data_schema:review.input_schema}]),{code:'contract_digest_conflict'});
    assert.deepEqual(bridge.inspect().contracts,{});
    const p=provider.provide(review,()=>output,{...echo,id:'p'});
    assert.throws(()=>caller.provide(p.contract,()=>output,{client:'provider'}),{code:'unauthorized'});
    const view=bridge.inspect();
    p.identity.application='caller';
    view.providers.p.digest='changed';
    const result=await caller.invoke(ref,data,{...intent,client:'provider',op:'dispose'});
    assert.equal(result.provider.application,'provider');
    assert.equal(result.declaration_digest,bridge.inspect().providers.p.digest);
    provider.dispose();
    provider.dispose();
    assert.throws(()=>client('provider','invoke'),{code:'duplicate_client'});
    assert.throws(()=>provider.register([review]),{code:'unauthorized'});
    await assert.rejects(caller.invoke(ref,data,{...intent,request_id:'fresh'}),{code:'no_provider'});
    assert.deepEqual(await caller.invoke(ref,data,intent),result);
  });

  test(backend+' event fanout isolates subscriber input and handler failure',async()=>{
    const {client}=setup(engine);
    const source=client('source','register_contract','publish','register_source');
    const feed=source.source(completed,{id:'events',source:'urn:event'});
    const sub=client('reader','subscribe');
    const calls=[];
    sub.subscribe(feed.contract,e=>{e.data.title='edited';throw Error('private');},{id:'first'});
    sub.subscribe(feed.contract,e=>calls.push(e),{id:'second'});
    const note={...data,revision:'A'};
    const result=await source.publish(feed.id,note,{id:'done-1'});
    assert.deepEqual(result.deliveries.map(r=>r.status),['failed','delivered']);
    assert.deepEqual(calls.map(e=>e.data),[note]);
    assert.equal(JSON.stringify(result).includes('private'),false);
    assert.equal((await source.publish(feed.id,note,{id:'done-1'})).duplicate,true);
    await assert.rejects(source.publish(feed.id,{...note,title:'different'},{id:'done-1'}),{code:'event_id_conflict'});
    await assert.rejects(source.publish(feed.id,data),{code:'invalid_event_data'});
    sub.dispose();
    assert.deepEqual((await source.publish(feed.id,note)).deliveries,[]);
    assert.equal(calls.length,1);
  });

  test(backend+' one active request cannot dispatch twice or change its payload',async()=>{
    const {caller,provider}=setup(engine);
    const gate=Promise.withResolvers();
    let count=0;
    provider.provide(review,async input=>{count++;input.task='bad';await gate.promise;return output;},echo);
    const first=caller.invoke(ref,data,intent);
    const second=caller.invoke(ref,data,intent);
    assert.equal(count,1);
    assert.equal(data.task,'A.md');
    await assert.rejects(caller.invoke(ref,{...data,title:'other'},intent),{code:'request_id_conflict'});
    gate.resolve();
    const [a,b]=await Promise.all([first,second]);
    assert.equal(a.status,'succeeded');
    assert.deepEqual(a,b);
    a.output.path='wrong';
    assert.equal(b.output.path,output.path);
    assert.deepEqual(await caller.invoke(ref,data,intent),b);
    assert.equal(count,1);
  });

  test(backend+' handler, schema and cancellation outcomes pass through Blood',async()=>{
    const {caller,provider}=setup(engine);
    const controller=new AbortController();
    let calls=0;
    provider.provide(review,async(input,{signal})=>{
      calls++;
      if(input.title==='throw')throw Error('provider secret');
      if(input.title==='malformed')return {};
      if(input.title==='abort'){
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        signal.throwIfAborted();
      }
      return output;
    },echo);
    const invoke=title=>caller.invoke(ref,{...data,title},{...intent,request_id:title,signal:controller.signal});
    const a=await invoke('throw');
    assert.equal(a.status,'outcome_indeterminate');
    assert.equal(JSON.stringify(a).includes('provider secret'),false);
    assert.deepEqual(await invoke('throw'),a);
    const b=await invoke('malformed');
    assert.equal(b.status,'failed');
    assert.equal(b.error.code,'invalid_action_output');
    const pending=invoke('abort');
    controller.abort();
    assert.equal((await pending).status,'cancelled');
    await assert.rejects(invoke('never'),{name:'AbortError'});
    assert.equal(calls,3);
  });

  test(backend+' provider unload during dispatch does not invent success or retry',async()=>{
    const {provider,caller}=setup(engine);
    const gate=Promise.withResolvers();
    let active;
    provider.provide(review,(_input,info)=>{active=info.signal;return gate.promise;},echo);
    const pending=caller.invoke(ref,data,intent);
    let retry;
    active.addEventListener('abort',()=>{
      retry=assert.rejects(caller.invoke(ref,data,{...intent,request_id:'retry'}),{code:'no_provider'});
      provider.dispose();
    });
    provider.dispose();
    await retry;
    const result=await pending;
    assert.ok(active.aborted);
    assert.equal(result.status,'outcome_indeterminate');
    gate.resolve(output);
    assert.deepEqual(await caller.invoke(ref,data,intent),result);
  });
}
