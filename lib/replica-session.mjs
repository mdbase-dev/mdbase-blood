import {parse,formatReply} from './engine.mjs';
import {wasmSessions,initialReplica,assertOk} from './session.mjs';
import {ReplicaError,synchronize} from './replica.mjs';
import {change} from './history.mjs';
import {queryPages} from './collection.mjs';

const request=Symbol('replicaAction');
class Endpoint {
  #session;
  #collection;
  #device;
  #head;
  #pending;
  constructor(session,opened) {
    this.#session=session;
    this.#collection=opened.collection;
    this.#device=opened.device;
    this.#head=opened.head;
    this.#pending=opened.pending;
  }
  get collection(){return this.#collection;}
  get device(){return this.#device;}
  get version(){return this.#session.version;}
  get head(){return {...this.#head};}
  get pending(){return this.#pending;}
  async [request](action,args,{ifVersion}={}) {
    const {version,valid,...out}=await this.#session.send({action,...args,if_version:ifVersion});
    if(!valid)throw new ReplicaError(out.error??{code:'invalid_response'});
    this.#head={...out.head};
    this.#pending=out.pending;
    return {valid,...out};
  }
  async serialize(options){return formatReply((await this[request]('checkpoint',{},options)).state);}
  witness(id){return this[request]('witness',{id});}
  async receipt(id){return (await this[request]('receipt',{id})).receipt;}
  async holder(id,{confirmed}={}){return (await this[request]('holder',{id,confirmed})).current;}
  async lookup(path,{confirmed}={}){return (await this[request]('holder',{path,confirmed})).current;}
  async deleted(id,{confirmed}={}){return (await this[request]('holder',{id,confirmed})).deleted;}
  view(){return this[request]('view');}
  plan(operations,options){return this.#session.plan(operations,options);}
  async #inspect(operation) {
    const response=await this.plan(operation);
    assertOk(response,operation.op);
    return response.results[0];
  }
  record(path){return this.#inspect({op:'read',path});}
  query(options={}){return this.#inspect({...options,op:'query'});}
  page(options={},after){return this.#inspect({...options,after,op:'query_page'});}
  pages(options={}){return queryPages(this,options);}
  executeBase(path,options={}){return this.#inspect({property_types:{},...options,op:'execute_base',path});}
  close(){return this.#session.close();}
  async [Symbol.asyncDispose](){await this.close();}
}

class ResidentLog extends Endpoint {
  read(after,{limit}={}){return this[request]('read',{after,limit});}
  append(packet,options){return this[request]('append',{packet},options);}
}
class ResidentReplica extends Endpoint {
  async submit(id,ops,options={}) {
    const mutation=change(ops,options);
    return (await this[request]('submit',{id,mutation},options)).receipt;
  }
  offer(options={}){return this[request]('offer',{limit:options.limit},options);}
  receive(packet,options){return this[request]('receive',{packet},options);}
  sync(log,options){return synchronize(this,log,options);}
}

export function replicaFactory(open) {
  async function start(service,{archive,collection,device,initial,...options}) {
    let input;
    if(archive!==undefined) {
      if(initial!==undefined||collection!==undefined||device!==undefined)throw TypeError('Archive and initial options are exclusive');
      const state=parse(archive);
      if(!state||Object.hasOwn(state,'device')===service)throw new ReplicaError({code:'wrong_endpoint'});
      input={state};
    } else {
      if(service?device!==undefined:typeof device!=='string')throw new ReplicaError({code:'wrong_endpoint'});
      input={collection,device,initial};
    }
    const opening={request:input};
    const files=initial?.files??input.state?.initial?.files??{};
    let session;
    try {
      session=await open(files,{...options,[initialReplica]:opening});
    } catch(error) {
      if(error.cause?.error)throw new ReplicaError(error.cause.error);
      throw error;
    }
    return service?new ResidentLog(session,opening.response):new ResidentReplica(session,opening.response);
  }
  return {openReplica:options=>start(false,options),openReplicaLog:options=>start(true,options)};
}

export async function wasmReplicas(bytes) {
  return replicaFactory(await wasmSessions(bytes));
}
