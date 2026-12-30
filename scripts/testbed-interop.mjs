// Collect public catalog decisions, delivered CloudEvents and actual handler
// calls. The test runner independently compares the resulting transcript.
import {strict as assert} from 'node:assert';
import {isDeepStrictEqual as same} from 'node:util';
import {InteropBridge,InteropError} from 'mdbase-blood/interop';
import {completed,review,fieldwork,identity} from '../examples/fieldwork.mjs';

export const exact=ref=>!!ref && /^sha256:[0-9a-f]{64}$/.test(ref.digest) && /^\d+\.\d+\.\d+$/.test(ref.version);

export function exactEvent(event,ref) {
  return exact(ref)&&event.type===ref.id&&event.mdbasecontractversion===ref.version&&
    event.mdbasecontractdigest===ref.digest;
}

function setup(engine) {
  const bridge=new InteropBridge(engine,{scope:'testbed'});
  const connect=(id,...roles)=>bridge.connect(id,{identity:identity(id),
    allow:Object.fromEntries(roles.map(role=>[role,true]))});
  return {bridge,connect,count:key=>Object.keys(bridge.inspect()[key]).length};
}

async function rejected(fn) {
  try{await fn();}
  catch(e){if(e instanceof InteropError)return e.code;throw e;}
  throw Error('Operation unexpectedly succeeded');
}

function describe(record,definition,bridge) {
  const {id,version}=definition;
  const registered=bridge.inspect().contracts[id+'@'+version];
  const schema=registered.contract_type==='event'?'data_schema':'input_schema';
  assert.deepEqual(registered[schema],definition[schema].value);
  record('arrange','application','contract.describe',{
    contract_type:registered.contract_type,schema:definition[schema].dialect,
  });
}

export async function events({engine,operation,fixtures,parameters:p,record}) {
  const {bridge,connect,count}=setup(engine);
  const application=operation==='interop.application-event-multicast';
  const invalid=operation==='interop.invalid-payload';
  const def=application?completed:fixtures['contract.record-changed'].value;
  const publisher=id=>connect(id,'register_contract','register_source','publish');
  const opts={source:'urn:mdbase:events'};
  if(operation==='interop.contract-digest-drift'){
    publisher('source-alpha').source(def,opts);
    record('arrange','source-alpha','event-source.register',{sources:count('sources')});
    const before=bridge.inspect();
    const other=structuredClone(def);
    assert.equal(p.mutate,'data_schema.value.properties.record_id.minLength');
    other.data_schema.value.properties.record_id.minLength++;
    const second=publisher('source-beta');
    const code=await rejected(()=>second.source(other,{source:'urn:mdbase:other'}));
    record('act','source-beta','event-source.register',{code},'rejected');
    record('observe','bridge','registry.inspect',{atomic:same(before,bridge.inspect()),sources:count('sources')});
    return;
  }
  const name=application?'application':'source';
  const source=publisher(name);
  const [ref]=source.register([def]);
  if(application)describe(record,def,bridge);
  const feed=source.source(ref,opts);
  const {id:contract,version}=feed.contract;
  record('arrange',name,'event-source.register',application?{sources:count('sources')}:invalid?{contract}:{contract,version});
  const consumers=p.consumers??(application?['timeline','summary']:['consumer']);
  const received=[];
  for(const [i,id] of consumers.entries()){
    const sub=connect(id,'subscribe');
    const key=sub.subscribe({id:contract,version:i===0?'^1.0.0':'>=1.0.0 <2.0.0'},event=>received.push({id,event}));
    const requirement=bridge.inspect().subscribers[key].requirement;
    if(!application)record('arrange',id,'event.subscribe',{version:requirement.version});
  }
  if(application)record('arrange','consumers','event.subscribe',{consumers:count('subscribers')});
  if(invalid) {
    const code=await rejected(()=>source.publish(feed.id,p.data));
    record('act',name,'event.publish',{code},'rejected');
    record('observe',consumers[0],'event.deliver',{deliveries:received.length},'skipped');
    return;
  }
  const data=application?fieldwork(engine).complete():{record_id:'note-1',revision:1};
  const {event,duplicate,deliveries}=await source.publish(feed.id,data,{id:p.event_id});
  assert.equal(deliveries.filter(d=>d.status==='delivered').length,received.length);
  for(const row of received)assert.deepEqual(row.event,event);
  const envelope={exact_contract:exactEvent(event,ref),specversion:event.specversion};
  record('act',name,'event.publish',application?envelope:{event_id:event.id});
  const ids=received.map(x=>x.id);
  record('observe','bridge','event.deliver',{deliveries:received.length,...(application?
    {distinct_consumers:new Set(ids).size}:{consumers:ids,duplicate,...envelope})});
}

export async function actions({engine,operation,fixtures,parameters:p,record}) {
  const {bridge,connect,count}=setup(engine);
  const application=operation==='interop.application-provider-lifecycle';
  const def=application?review:fixtures['contract.record-annotate'].value;
  const {id:contract}=def;
  if(operation==='interop.authority-boundary') {
    const client=connect(p.denied_application,'register_contract');
    const [ref]=client.register([def]);
    record('arrange',p.denied_application,'contract.validate',{contract:ref.id});
    const code=await rejected(()=>client.provide(ref,()=>{}));
    record('act',p.denied_application,'action-provider.register',{code},'rejected');
    record('observe','bridge','registry.inspect',{providers:count('providers')});
    return;
  }
  const calls=[];
  const app=application?fieldwork(engine):undefined;
  const request=p.request_id??'testbed-action';
  const replay=operation==='interop.request-replay';
  const disappear=operation==='interop.provider-disappearance';
  const providers=p.providers??[application?'application':p.provider??'provider-alpha'];
  const clients=[];
  let ref;
  for(const id of providers) {
    const client=connect(id,'register_contract','register_provider');
    clients.push(client);
    [ref]=client.register([def]);
    if(application)describe(record,def,bridge);
    const declaration=client.provide(ref,(data,attempt)=>{
      calls.push({id,attempt});
      return application?app.followup(data):{record_id:data.record_id,applied:true};
    },{id,handler_id:id+'.handle',idempotency:'request',cancellation:'cooperative'});
    const {idempotency}=declaration;
    record('arrange',id,'action-provider.register',
      application||disappear?{providers:count('providers')}:
      replay?{idempotency}:providers.length===1?{contract:declaration.contract.id,idempotency}:
      {contract:declaration.contract.id});
  }
  const caller=connect('caller','invoke');
  const input={record_id:'note-1',label:'observed'};
  if(application){
    const {task,title}=app.complete();
    const result=await caller.invoke(ref,{task,title},{idempotency_key:request});
    assert.equal(result.status,'succeeded');
    assert.equal(app.db.read(result.output.path).frontmatter.status,'open');
    record('act','caller','action.invoke',{exact_contract:exact(result.contract)&&same(result.contract,ref),provider_calls:calls.length});
    const code=await rejected(()=>caller.invoke(ref,{task},{idempotency_key:'bad'}));
    record('act','caller','action.invoke',{code},'rejected');
    clients[0].dispose();
    record('act','application','client.dispose',{providers:count('providers')});
    const missing=await rejected(()=>caller.invoke(ref,{task,title},{idempotency_key:'unloaded'}));
    record('observe','caller','action.invoke',{code:missing},'rejected');
    assert.equal(calls.length,1);
    return;
  }
  const invoke=()=>caller.invoke({id:contract,version:'^1.0.0'},input,{
    request_id:request,idempotency_key:p.idempotency_key??request,requested_provider:p.selected,
  });
  if(disappear||operation==='interop.action-ambiguous'){
    if(disappear){
      clients[0].dispose();
      record('act',providers[0],'client.dispose',{providers:count('providers')});
    }
    const code=await rejected(invoke);
    record(disappear?'observe':'act','caller','action.invoke',{code,provider_calls:calls.length},'rejected');
    return;
  }
  const first=await invoke();
  assert.equal(first.status,'succeeded');
  assert.equal(first.output.record_id,input.record_id);
  const {request_id,provider:{application:provider}}=first;
  record('act','caller','action.invoke',p.selected?{selected:provider}:{request_id});
  let stats;
  if(replay){
    const second=await invoke();
    record('act','caller','action.replay',{request_id:second.request_id});
    stats={handler_calls:calls.length,same_outcome:same(first,second)};
  }else if(p.selected){
    const hits=id=>calls.filter(x=>x.id===id).length;
    stats={provider,provider_alpha_calls:hits(providers[0]),provider_beta_calls:hits(providers[1])};
  }else{
    stats={exact_contract:exact(first.contract)&&same(first.contract,ref),provider,provider_calls:calls.length,request_id};
  }
  record('observe','bridge','action.outcome',stats);
}
