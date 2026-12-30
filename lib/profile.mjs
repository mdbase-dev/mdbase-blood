// Live callbacks and policy stay with this host. Blood owns the declarations,
// event evidence, candidate search, request history and portable outcomes.
import { InteropError, ActionHandlerError } from './interop-errors.mjs';

const snapshot=structuredClone;
const callers=new WeakMap();
const descriptions=new WeakMap();
// A JSON description is useful for planning. Live dispatch also needs proof
// that the selected registration still belongs to this bridge instance.
export function pinWorkflow(client,description) {
  const endpoint=callers.get(client),issued=descriptions.get(description);
  if(!endpoint||!issued||issued.hub!==endpoint.hub||issued.bytes!==JSON.stringify(portable(description)))
    reject('requested_provider_unavailable');
  return (request,binding,check)=>endpoint.invoke(request,{keys:issued.keys,binding,check});
}
const roles={register_contract:true,register_provider:true,invoke:true,subscribe:true,register_source:true,publish:true};
const defaults={delivery:['ephemeral'],ordering:['none'],cancellation:true,deadlines:true,
  provider_discovery:true,request_deduplication:true,cross_process_identity:false};
const protocolErrors=new Set(['unknown_contract','unsupported_contract_version','contract_digest_conflict',
  'invalid_event_data','invalid_action_input','invalid_action_output','no_provider','ambiguous_provider',
  'requested_provider_unavailable','unauthorized','capability_denied','request_rejected','deadline_exceeded',
  'cancellation_unsupported','cancelled','handler_failure','outcome_indeterminate','transport_unavailable',
  'unsupported_transport_capability']);
function reject(code='request_rejected') {throw new InteropError(code,code.replaceAll('_',' '));}
function errorOf(value) {
  const code=value?.code;
  if(code==='event_id_conflict')reject('contract_digest_conflict');
  if(code==='invalid_event_time')reject('invalid_event_data');
  if(protocolErrors.has(code))reject(code);
  reject();
}
function take(input,keys) {
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(input,k)&&input[k]!==undefined).map(k=>[k,input[k]]));
}
export function portable(value,code='request_rejected') {
  // Refuse coercions such as Date.toJSON(), omitted properties, sparse
  // arrays, lone surrogates and lossy integers before crossing the ABI.
  const active=new Set();
  function copy(v,depth) {
    if(v===null||typeof v==='boolean')return v;
    if(typeof v==='string'&&v.isWellFormed())return v;
    if(typeof v==='number'&&Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v)))return v;
    if(typeof v!=='object'||active.has(v)||depth>=96)reject(code);
    const array=Array.isArray(v);
    if(!array&&Object.getPrototypeOf(v)!==null&&Object.getPrototypeOf(v)!==Object.prototype)reject(code);
    active.add(v);
    const pairs=[];
    for(const key of Reflect.ownKeys(v)) {
      if(array&&key==='length')continue;
      if(typeof key!=='string'||!key.isWellFormed()||(array&&key!==String(pairs.length)))reject(code);
      const d=Object.getOwnPropertyDescriptor(v,key);
      if(!d?.enumerable||!Object.hasOwn(d,'value'))reject(code);
      pairs.push([key,copy(d.value,depth+1)]);
    }
    active.delete(v);
    if(array&&pairs.length!==v.length)reject(code);
    return array?pairs.map(x=>x[1]):Object.fromEntries(pairs);
  }
  return copy(value,0);
}
function identity(input) {
  const who=portable(take(input,['application','implementation','version','instance_id']));
  for(const key of ['application','implementation','instance_id']){
    if(key==='instance_id'&&who[key]===undefined)continue;
    if(typeof who[key]!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u.test(who[key]))reject();
  }
  if(typeof who.version!=='string'||!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(who.version))reject();
  return who;
}
function sourceURI(who) {
  return 'urn:mdbase:app:'+ [who.application,who.implementation,who.instance_id].filter(Boolean).map(encodeURIComponent).join(':');
}
function capabilities(transport,needs={}) {
  for(const [key,value] of Object.entries(needs)) {
    if(Array.isArray(value)?value.some(v=>!transport[key]?.includes(v)):
      typeof value==='number'?!(transport[key]>=value):value===true&&transport[key]!==true)
      reject('unsupported_transport_capability');
  }
}
function orderCandidates(a,b) {
  return a.identity.application.localeCompare(b.identity.application)||
    a.identity.implementation.localeCompare(b.identity.implementation)||
    (a.identity.instance_id??'').localeCompare(b.identity.instance_id??'')||
    a.handler_id.localeCompare(b.handler_id);
}
function order(a,b) {return a.declaration_id.localeCompare(b.declaration_id);}
function later(callback,deadline,now) {
  let timer;
  function check() {
    const delay=deadline-now().getTime();
    if(delay<=0)callback();
    else timer=setTimeout(check,Math.min(delay,2147483647));
  }
  check();
  return ()=>clearTimeout(timer);
}

class ProfileBridge {
  #engine;
  #options;
  #next;
  #now;
  #active=true;
  #clients=Object.create(null);
  #contracts=new Map();
  #handles=new Map();
  #handlers=new Map();
  #listeners=new Map();
  #pending=new Map();
  #token=0;
  #state={};
  constructor(engine,options={}) {
    this.#engine=engine;
    this.#options={...options};
    this.#now=options.now??(()=>new Date());
    this.#next=options.idFactory??(prefix=>prefix+'_'+crypto.randomUUID());
    this.profileVersion='0.1';
    const transport=snapshot({...defaults,...options.transport});
    for(const key of ['delivery','ordering'])Object.freeze(transport[key]);
    this.transport=Object.freeze(transport);
    for(const n of [options.completedRequestLimit,options.recentEventLimit,transport.max_payload_bytes])
      if(n!==undefined&&(!Number.isSafeInteger(n)||n<1))reject();
  }
  #open(client) {
    if(!this.#active||client!==undefined&&!Object.hasOwn(this.#clients,client))reject('transport_unavailable');
    return this.#clients[client]?.identity;
  }
  #step(client,command,commit=true) {
    this.#open(client);
    const limit=command.op==='publish'?this.#options.recentEventLimit:this.#options.completedRequestLimit;
    const {state,...result}=this.#engine({op:'interop',scope:'in-memory',now:this.#now().toISOString(),
      clients:this.#clients,state:this.#state,command:{...command,client,limit:limit??1000,
        max_payload_bytes:this.transport.max_payload_bytes}});
    if(!result.valid||!state)errorOf(result.error);
    if(commit)this.#state=state;
    return result;
  }
  #report(code,info,cause) {
    try{this.#options.onDiagnostic?.({severity:'error',code,message:code.replaceAll('_',' '),...snapshot(info),cause});}
    catch{/* A diagnostic sink cannot change a decision or suppress delivery. */}
  }
  async #allowed(request) {
    try{return await this.#options.authorize?.(snapshot(request))===true;}
    catch(e){this.#report('authorization_failed',{principal:request.principal},e);return false;}
  }
  async #authorize(request) {
    if(!await this.#allowed(request))reject('unauthorized');
  }
  connect(input) {
    this.#open();
    const who=identity(input),client=this.#next('client');
    if(!client||typeof client!=='string'||Object.hasOwn(this.#clients,client)||Object.hasOwn(this.#state.closed??{},client))reject();
    this.#clients[client]={identity:who,allow:roles};
    const api=Object.freeze({
      identity:snapshot(who),
      registerActionProvider:input=>this.#register(client,'provider',input),
      registerEventSource:input=>this.#register(client,'source',input),
      publishEvent:input=>this.#publish(client,input),
      subscribeEvents:(spec,listener)=>this.#subscribe(client,spec,listener),
      invokeAction:input=>this.#invoke(client,input),
      cancelAction:(id,reason)=>this.#cancel(client,id,reason),
      dispose:async()=>this.#close(client),
    });
    callers.set(api,{hub:this,invoke:(request,guard)=>this.#invoke(client,request,guard)});
    return api;
  }
  describe() {
    this.#open();
    const groups=[...this.#handles.values()].map(x=>x.declaration).filter(Boolean);
    const description=snapshot({profile_version:'0.1',transport:this.transport,contracts:[...this.#contracts.values()]
      .sort((a,b)=>a.reference.id.localeCompare(b.reference.id)||a.reference.version.localeCompare(b.reference.version)),
      event_sources:groups.filter(x=>x.contracts).sort(order),action_providers:groups.filter(x=>x.handlers).sort(order)});
    descriptions.set(description,{hub:this,keys:new Set(this.#handlers.keys()),bytes:JSON.stringify(description)});
    return description;
  }
  #add(handle) {
    this.#handles.set(handle.id,handle);
    return {...(handle.declaration?{declaration:snapshot(handle.declaration)}:{}),
      dispose:async()=>{if(this.#handles.get(handle.id)===handle)this.#unload(handle);}};
  }
  async #register(client,kind,input) {
    const principal=this.#open(client),action=kind==='provider';
    const id=JSON.stringify([client,kind,input.declaration_id]);
    const entries=action?input.handlers:input.contracts;
    if(this.#handles.has(id)||!Array.isArray(entries)||!entries.length)reject();
    const handlers=action?entries.map(x=>x.handler):[];
    if(handlers.some(fn=>typeof fn!=='function'))reject();
    const items=entries.map(x=>portable(take(x,action?
      ['contract','requirement','binding','handler_id','idempotency','cancellation','max_concurrency']:
      ['contract','requirement','binding','ordering'])));
    const keys=items.map(()=>'registration-'+(++this.#token));
    const cmd={op:'register',kind,declaration_id:input.declaration_id,keys,source:sourceURI(principal),items};
    const proposal=this.#step(client,cmd,false).declaration;
    const rows=action?proposal.handlers:proposal.contracts;
    for(const {resolved} of rows)await this.#authorize({principal,contract:resolved,...(action?
      {operation:'register_action_provider',provider:principal}:{operation:'register_event_source'})});
    // Policy hooks may suspend, publish or dispose. Recheck against live state.
    if(this.#handles.has(id))reject();
    const {declaration}=this.#step(client,cmd);
    rows.forEach(({resolved},i)=>{
      this.#contracts.set(resolved.id+'@'+resolved.version,{reference:resolved,artifact:items[i].contract});
      if(action)this.#handlers.set(keys[i],{client,run:handlers[i]});
    });
    return this.#add({client,kind,id,keys,declaration});
  }
  async #subscribe(client,spec,listener) {
    const principal=this.#open(client),contract=portable(spec.contract);
    if(typeof listener!=='function')reject();
    capabilities(this.transport,spec.require_transport);
    await this.#authorize({principal,contract,operation:'subscribe_event'});
    const id=this.#next('subscription');
    this.#step(client,{op:'subscribe',contract,id});
    this.#listeners.set(id,{client,listener});
    return this.#add({id:JSON.stringify([client,'subscription',id]),kind:'subscription',client,keys:[id]});
  }
  async #publish(client,input) {
    const principal=this.#open(client);
    const event=portable(take(input,['id','time','subject','contract','extensions','correlation_id','causation_id','data']),'invalid_event_data');
    if(!Object.hasOwn(event,'data'))reject('invalid_event_data');
    const source=Object.values(this.#state.sources??{}).find(s=>s.client===client&&
      s.contract.id===event.contract?.id&&s.contract.version===event.contract?.version);
    if(!source)reject('unknown_contract');
    const evidence={contract:source.contract,...take(event,['subject'])};
    await this.#authorize({operation:'publish_event',principal,...evidence});
    const result=this.#step(client,{...event,op:'publish',source_id:source.id,id:event.id??this.#next('evt'),
      time:event.time??this.#now().toISOString()});
    const outcomes=await Promise.all(result.deliveries.map(async item=>{
      const sub=this.#listeners.get(item.subscription);
      if(!sub||sub.client!==item.client)return false;
      const who=this.#clients[sub.client]?.identity;
      if(!who||!await this.#allowed({operation:'subscribe_event',principal:who,...evidence}))return false;
      if(this.#listeners.get(item.subscription)!==sub)return false;
      try{await sub.listener(snapshot(item.event));return true;}
      catch(e){this.#report('event_consumer_failed',{contract:evidence.contract},e);return false;}
    }));
    return {event:result.event,deliveries:outcomes.filter(Boolean).length,duplicate:result.duplicate};
  }

  async #replay(row) {
    if(row.outcome)return row.outcome;
    const pending=this.#pending.get(row.key);
    if(!pending)reject('outcome_indeterminate');
    return snapshot(await pending.promise);
  }
  async #invoke(client,input,guard) {
    const principal=this.#open(client);
    const intent=portable(take(input,['request_id','created_at','contract','input','correlation_id',
      'causation_id','deadline','idempotency_key','subject','requested_provider']),'invalid_action_input');
    if(!Object.hasOwn(intent,'input'))reject('invalid_action_input');
    if(intent.deadline&&!this.transport.deadlines)reject('unsupported_transport_capability');
    intent.request_id??=this.#next('req');
    intent.created_at??=this.#now().toISOString();
    const resolved=this.#step(client,{op:'resolve',...intent});
    if(resolved.duplicate)return this.#replay(resolved);
    if(guard){
      const pin=guard.binding;
      resolved.candidates=resolved.candidates.filter(row=>guard.keys.has(row.id)&&
        row.handler_id===pin.handler_id&&row.digest===pin.provider_declaration_digest&&
        row.contract.digest===pin.contract.digest);
      if(resolved.candidates.length!==1)reject('requested_provider_unavailable');
    }
    const granted=[];
    let authorized;
    for(const row of resolved.candidates.sort(orderCandidates)){
      const request={principal,operation:'invoke_action',contract:row.contract,
        provider:row.identity,...take(intent,['subject'])};
      if(await this.#allowed(request)){
        granted.push(row.id);
        authorized=request;
      }
    }
    if(!granted.length)reject('unauthorized');
    if(granted.length>1)reject('ambiguous_provider');
    const context=await this.#options.authorizationContext?.(snapshot(authorized));
    if(context!==undefined&&typeof context!=='string')reject();
    if(guard)await guard.check();
    const admitted=this.#step(client,{op:'invoke',...intent,granted,authorization_context:context,
      invocation_id:this.#next('inv'),attempt_id:this.#next('attempt')});
    if(admitted.duplicate)return this.#replay(admitted);
    const {key,invocation,provider_id}=admitted;
    const handler=this.#handlers.get(provider_id);
    const task={...Promise.withResolvers(),client,key,invocation,handler,provider_id,guard,controller:new AbortController()};
    this.#pending.set(key,task);
    if(handler)this.#run(task).catch(e=>this.#abandon(task,e));
    else this.#abandon(task);
    return snapshot(await task.promise);
  }
  async #run(task) {
    const {invocation,handler,controller,key}=task;
    const {signal}=controller;
    if(invocation.deadline)task.clear=later(
      ()=>controller.abort(new InteropError('deadline_exceeded')),Date.parse(invocation.deadline),this.#now);
    if(this.#options.onInvocation)await this.#options.onInvocation(snapshot(invocation));
    if(this.#pending.get(key)!==task)return;
    if(task.guard&&this.#options.onInvocation) {
      // A host observer can suspend or change policy after admission.
      try{await task.guard.check();}
      catch {
        if(this.#pending.get(key)!==task)return;
        const {outcome}=this.#step(handler.client,{op:'complete',key,attempt_id:invocation.attempt_id,
          outcome_id:this.#next('outcome'),status:'failed',failure:'capability_denied'});
        this.#pending.delete(key);
        task.clear?.();
        task.resolve(outcome);
        return;
      }
      if(this.#pending.get(key)!==task)return;
    }
    let response;
    try {
      if(signal.aborted)throw signal.reason;
      const value=await handler.run(snapshot(invocation.input),{invocation:snapshot(invocation),signal});
      response={status:'succeeded',output:portable(value,'invalid_action_output')};
    } catch(e) {
      if(e instanceof ActionHandlerError&&['rejected','failed','outcome_indeterminate'].includes(e.status)) {
        try{response={status:e.status,error:portable(e.error)};}
        catch{response={status:'failed'};}
      } else if(e instanceof InteropError&&e.code==='invalid_action_output'){
        response={status:'failed',failure:e.code};
      } else {
        if(!signal.aborted)this.#report('action_handler_failed',{principal:invocation.provider,contract:invocation.contract},e);
        response={status:'failed'};
      }
    }
    if(this.#pending.get(key)!==task)return;
    if(signal.aborted)response=signal.reason?.code==='deadline_exceeded'?
      {status:'failed',failure:'deadline_exceeded'}:{status:'cancelled'};
    const {outcome}=this.#step(handler.client,{op:'complete',key,attempt_id:invocation.attempt_id,
      outcome_id:this.#next('outcome'),...response});
    this.#pending.delete(key);
    task.clear?.();
    task.resolve(outcome);
  }
  async #cancel(client,id,reason) {
    const principal=this.#open(client);
    const saved=Object.values(this.#state.invocations??{}).find(inv=>inv.request_id===id);
    if(!saved)return null;
    if(saved.caller_client!==client)reject('unauthorized');
    if(saved.portable_outcome)return snapshot(saved.portable_outcome);
    const key=saved.invocation_id,task=this.#pending.get(key);
    if(!task)reject('outcome_indeterminate');
    await this.#authorize({operation:'cancel_action',principal,...take(saved,['provider','contract','subject'])});
    if(!this.transport.cancellation)reject('unsupported_transport_capability');
    if(this.#pending.get(key)===task) {
      const result=this.#step(client,{op:'cancel',key});
      if(result.cancel)task.controller.abort(new InteropError('cancelled',reason));
    }
    return snapshot(await task.promise);
  }
  #abandon(task,cause,defer=false) {
    if(!this.#pending.delete(task.key))return;
    task.clear?.();
    try {
      const {outcome}=this.#step(task.client,{op:'abandon',key:task.key,outcome_id:this.#next('outcome')});
      task.resolve(outcome);
    }catch(e){task.reject(e);}
    if(!defer)task.controller.abort();
    if(cause)this.#report('action_handler_failed',{contract:task.invocation.contract},cause);
  }
  #retire(handle) {
    this.#handles.delete(handle.id);
    for(const key of handle.keys) {
      if(handle.kind==='subscription')this.#listeners.delete(key);
      if(handle.kind==='provider')this.#handlers.delete(key);
    }
  }
  #unload(handle) {
    const {client,kind,keys}=handle;
    const tasks=kind==='provider'?[...this.#pending.values()].filter(task=>keys.includes(task.provider_id)):[];
    for(const task of tasks)this.#abandon(task,null,true);
    this.#step(client,{op:'unregister',kind,keys});
    this.#retire(handle);
    for(const task of tasks)task.controller.abort();
  }
  #close(client) {
    if(!Object.hasOwn(this.#clients,client))return;
    const tasks=[...this.#pending.values()].filter(task=>task.client===client||task.handler?.client===client);
    for(const task of tasks)this.#abandon(task,null,true);
    this.#step(client,{op:'dispose'});
    delete this.#clients[client];
    for(const handle of this.#handles.values())if(handle.client===client)this.#retire(handle);
    for(const task of tasks)task.controller.abort();
  }
  async dispose() {
    if(!this.#active)return;
    // Settle owned requests first, then invalidate every handle before
    // signalling. Abort listeners can synchronously re-enter the bridge.
    const tasks=[...this.#pending.values()];
    for(const task of tasks)this.#abandon(task,null,true);
    this.#active=false;
    this.#clients=Object.create(null);
    this.#state={};
    for(const map of [this.#listeners,this.#handlers,this.#handles,this.#contracts])map.clear();
    for(const task of tasks)task.controller.abort();
  }
}

export function createInteropProfile(engine) {
  if(typeof engine!=='function')throw TypeError('Expected a Blood engine');
  function read(command) {
    const client='digest';
    const reply=engine({op:'interop',scope:'digest',now:'2000-01-01T00:00:00Z',
      clients:{digest:{identity:{application:'digest',implementation:'digest',version:'1.0.0'},allow:{register_contract:true}}},
      command:{...command,client}});
    if(!reply.valid)errorOf(reply.error);
    return reply;
  }
  const reference=artifact=>read({op:'reference',contract:portable(artifact)});
  async function exactContractReference(artifact){return reference(artifact).reference;}
  return Object.freeze({
    InMemoryInteropBridge:class InMemoryInteropBridge extends ProfileBridge {
      constructor(options){super(engine,options);}
    },
    ActionHandlerError,InteropError,exactContractReference,
    MDBASE_INTEROP_PROFILE_VERSION:'0.1',CLOUDEVENTS_SPEC_VERSION:'1.0',
    inlineSchema(value){return {dialect:'json-schema-2020-12',value:portable(value)};},
    resolvedSchema(wrapper){
      if(!Object.hasOwn(wrapper,'value'))reject('contract_digest_conflict');
      return portable(wrapper.value);
    },
    async portableDigest(value){return read({op:'digest',value:portable(value)}).digest;},
    contractDigestInput(artifact){return reference(artifact).input;},
    async contractDigest(artifact){return (await exactContractReference(artifact)).digest;},
  });
}
