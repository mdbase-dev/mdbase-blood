// A trusted host creates clients and grants roles. Applications receive
// just their own handle. Blood resolves contracts, validates payloads,
// selects recipients and owns the invocation and replay state.
export class InteropError extends Error {
  constructor(error) {
    super(error?.message??error?.code??'Invalid bridge reply');
    this.name='InteropError';
    this.code=error?.code??'invalid_reply';
    this.detail=structuredClone(error);
  }
}

function pick(value,fields) {
  const selected={};
  for(const key of fields)if(Object.hasOwn(value,key))selected[key]=value[key];
  return selected;
}
function checkName(id) {
  if(typeof id!=='string'||!id)throw new TypeError('Expected an identifier');
  return id;
}
function callback(fn) {
  if(typeof fn!=='function')throw new TypeError('Expected a handler');
  return fn;
}
function random(kind) {return kind+'-'+globalThis.crypto.randomUUID();}

export class InteropBridge {
  #engine;
  #context;
  #now;
  #state={};
  #listeners=new Map();
  #handlers=new Map();
  #pending=new Map();
  constructor(engine,{scope,now=()=>new Date().toISOString(),capabilities=[]}) {
    this.#engine=engine;
    this.#context={scope:checkName(scope),capabilities:structuredClone(capabilities),clients:Object.create(null)};
    this.#now=now;
  }

  #apply(client,...commands) {
    const input={...this.#context,op:'bridge',state:this.#state,now:this.#now(),
      commands:commands.map(command=>({...command,client}))};
    const {state,results,error}=this.#engine(input);
    if(!results||results.length!==commands.length)throw new InteropError(error);
    for(const result of results)if(!result.valid)throw new InteropError(result.error);
    // Reject the entire group on registration or declaration failure,
    // including a freshly introduced artifact in the same request.
    this.#state=state;
    return results.at(-1);
  }

  #declare(client,ref,command) {
    if(ref?.kind!=='mdbase.contract')return this.#apply(client,{...command,contract:ref});
    return this.#apply(client,{op:'register_contracts',artifacts:[ref]},
      {...command,contract:pick(ref,['id','version'])});
  }

  inspect() {
    const {contracts={},sources={},providers={},subscribers={}}=this.#state;
    return structuredClone({contracts,sources,providers,subscribers});
  }

  connect(client,{identity,allow={}}) {
    checkName(client);
    const {clients}=this.#context;
    if(Object.hasOwn(clients,client)||Object.hasOwn(this.#state.closed??{},client))throw new InteropError({code:'duplicate_client'});
    clients[client]=structuredClone({identity,allow});
    let disposed=false;
    return Object.freeze({
      register:(artifacts,options={})=>{
        return this.#apply(client,{op:'register_contracts',artifacts,...pick(options,['assets','path'])}).contracts;
      },
      source:(contract,options)=>{
        const id=options.id??random('source');
        return this.#declare(client,contract,{op:'register_source',id,
          ...pick(options,['source','binding','ordering'])}).declaration;
      },
      subscribe:(contract,receive,{id=random('subscription')}={})=>{
        callback(receive);
        const {subscription}=this.#declare(client,contract,{op:'subscribe',id});
        this.#listeners.set(subscription,{client,receive});
        return subscription;
      },
      publish:(source_id,data,options={})=>this.#publish(client,source_id,data,options),
      provide:(contract,handle,options={})=>{
        callback(handle);
        const id=options.id??random('provider');
        const {declaration}=this.#declare(client,contract,{op:'register_provider',id,
          handler_id:options.handler_id??id,...pick(options,['idempotency','cancellation','binding','limits'])});
        this.#handlers.set(declaration.id,{client,handle});
        return declaration;
      },
      invoke:(contract,input,options={})=>this.#invoke(client,contract,input,options),
      dispose:()=>{
        if(disposed)return;
        disposed=true;
        try{this.#dispose(client);}catch(e){disposed=false;throw e;}
      },
    });
  }

  async #publish(client,source_id,data,options) {
    const {event,duplicate,deliveries}=this.#apply(client,{op:'publish',source_id,data,
      ...pick(options,['id','subject','time','correlation_id','causation_id'])});
    const received=await Promise.all(deliveries.map(async row=>{
      const sub=this.#listeners.get(row.subscription);
      const info=pick(row,['client','subscription']);
      if(!sub||sub.client!==row.client)return {...info,status:'disposed'};
      try {
        await sub.receive(structuredClone(row.event));
        return {...info,status:'delivered'};
      }catch{
        // Delivery failures stay independent. Never expose one client's
        // exception or private payload to another client.
        return {...info,status:'failed'};
      }
    }));
    return {event,duplicate,deliveries:received};
  }

  async #invoke(client,contract,input,options) {
    const {signal}=options;
    if(signal?.aborted)throw signal.reason;
    if(signal!=null && !(signal instanceof AbortSignal))throw TypeError('Expected AbortSignal');
    const {invocation,duplicate}=this.#apply(client,{op:'admit',contract,input,
      ...pick(options,['request_id','requested_provider','idempotency_key','deadline','correlation_id','causation_id'])});
    const {invocation_id,provider_client}=invocation;
    if(duplicate) {
      if(invocation.outcome)return invocation.outcome;
      const pending=this.#pending.get(invocation_id);
      if(!pending)throw new InteropError({code:'outcome_indeterminate'});
      return structuredClone(await pending.promise);
    }
    const {dispatch,outcome}=this.#apply(client,{op:'dispatch',invocation_id});
    if(outcome)return outcome;
    const handler=this.#handlers.get(dispatch.provider_id);
    if(!handler||handler.client!==provider_client)
      return this.#apply(client,{op:'abandon',invocation_id}).outcome;
    const controller=new AbortController();
    const {promise,resolve,reject}=Promise.withResolvers();
    const task={client,provider_client,controller,promise,resolve,reject};
    this.#pending.set(invocation_id,task);
    const cancel=()=>{
      if(!this.#pending.has(invocation_id))return;
      try {
        const decision=this.#apply(client,{op:'cancel',invocation_id});
        if(decision.cancel)controller.abort();
      } catch(e) {
        // If the provider does not support cancellation the original
        // request is still live. A late result remains authoritative.
        if(e.code!=='cancellation_unsupported')this.#abandon(invocation_id,task);
      }
    };
    signal?.addEventListener('abort',cancel,{once:true});
    this.#run(handler.handle,dispatch,task).catch(reject);
    try {return structuredClone(await promise);}
    finally {
      signal?.removeEventListener('abort',cancel);
      this.#pending.delete(invocation_id);
    }
  }

  async #run(handle,dispatch,task) {
    const {invocation_id,attempt_id,provider_client}=dispatch;
    const {signal}=task.controller;
    let status='succeeded',output;
    try {
      const {input,...info}=structuredClone(dispatch);
      output=structuredClone(await handle(input,{...info,signal}));
    }catch(e){
      status=signal.aborted && e?.name==='AbortError'?'cancelled':'outcome_indeterminate';
    }
    if(this.#pending.get(invocation_id)!==task)return;
    try {
      const result=this.#apply(provider_client,{op:'complete',invocation_id,attempt_id,status,output});
      task.resolve(result.outcome);
    }catch{
      this.#abandon(invocation_id,task);
    }
  }

  #abandon(invocation_id,task,defer=false) {
    if(!this.#pending.delete(invocation_id))return;
    try {
      const result=this.#apply(task.client,{op:'abandon',invocation_id});
      task.resolve(result.outcome);
    }catch(e){task.reject(e);}
    if(!defer)task.controller.abort();
  }
  #dispose(client) {
    // A synchronous abort listener may call invoke() again. Retire all
    // declarations first so a listener cannot dispatch back into this client.
    const signals=[];
    for(const [id,task] of this.#pending){
      if(task.provider_client===client||task.client===client){
        this.#abandon(id,task,true);
        signals.push(task.controller);
      }
    }
    try{
      this.#apply(client,{op:'dispose'});
      delete this.#context.clients[client];
      for(const entries of [this.#listeners,this.#handlers])
        for(const [id,row] of entries)if(row.client===client)entries.delete(id);
    }finally{for(const controller of signals)controller.abort();}
  }
}
