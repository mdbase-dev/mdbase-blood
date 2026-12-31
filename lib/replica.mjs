import {parse, formatReply} from './engine.mjs';
import {change} from './history.mjs';
import {Collection} from './collection.mjs';

function run(engine, command) {
  const out=engine({op:'replica',...command});
  if (!out.valid) throw new ReplicaError(out.error??{code:'invalid_response'});
  return out;
}
export class ReplicaError extends Error {
  constructor(problem) {
    super('Replica exchange failed ('+problem.code+')',{cause:problem});
    this.name='ReplicaError';
    this.code=problem.code;
  }
}

const resume=Symbol('resume');
const invoke=Symbol('invoke');
class Endpoint {
  #engine;
  #saved;
  #head;
  #pending;
  constructor(engine,options,service) {
    this.#engine=engine;
    const file=options?.[resume];
    const data=file===undefined?undefined:parse(file);
    if (file!==undefined) {
      if (!data || service===Object.hasOwn(data,'device')) throw new ReplicaError({code:'wrong_endpoint'});
      this.#saved=data;
      this[invoke]('verify');
    } else {
      if (!service && typeof options?.device!=='string') throw TypeError('Expected a device identifier');
      this[invoke]('open',{collection:options?.collection,initial:options?.initial,
        device:service?undefined:options.device});
    }
  }
  [invoke](action,args) {
    const {state,...response}=run(this.#engine,{action,state:this.#saved,...args});
    if (state) this.#saved=state;
    this.#head={...response.head};
    this.#pending=response.pending;
    return response;
  }
  get head() {return {...this.#head};}
  get collection() {return this.#saved.collection;}
  get device() {return this.#saved.device;}
  get pending() {return this.#pending;}
  serialize() {return formatReply(this.#saved);}
  view() {return this[invoke]('view');}
  witness(id) {return this[invoke]('witness',{id});}
  receipt(id) {
    const {receipts}=this.view();
    return Object.hasOwn(receipts,id)?receipts[id]:undefined;
  }
  asCollection() {
    const {visible}=this.view();
    return new Collection(this.#engine,visible.files,{mtimes:visible.mtimes});
  }
}

export class ReplicaLog extends Endpoint {
  constructor(engine,options) {super(engine,options,true);}
  static restore(engine,text) {return new ReplicaLog(engine,{[resume]:text});}
  extensionLength(after) {return this[invoke]('check_extension',{after}).added;}
  append(packet) {return this[invoke]('append',{packet});}
  read(after,{limit}={}) {return this[invoke]('read',{after,limit});}
}

export class Replica extends Endpoint {
  constructor(engine,options) {super(engine,options,false);}
  static restore(engine,text) {return new Replica(engine,{[resume]:text});}
  submit(id,ops,options={}) {
    const mutation=change(ops,options);
    const retain=options.retainCapture===true&&mutation.source==='external';
    return this[invoke]('submit',{id,mutation,...(retain?{retain_capture:true}:{})}).receipt;
  }
  offer({limit}={}) {return this[invoke]('offer',{limit});}
  receive(packet) {return this[invoke]('receive',{packet});}
  sync(log,options) {return synchronize(this,log,options);}
}

// An append response is never a receipt. Read the committed prefix back
// even after a successful append. A lost reply leaves the queue retryable.
export async function synchronize(peer,log,{limit=64,rounds=128,signal}={}) {
  if (!Number.isSafeInteger(rounds) || rounds<1) throw RangeError('Expected a positive number of rounds');
  const receipts=[];
  let raced=0;
  for (let round=1;round<=rounds;round++) {
    signal?.throwIfAborted();
    const {packet,head}=await log.read(peer.head,{limit});
    signal?.throwIfAborted();
    const got=await peer.receive(packet);
    receipts.push(...got.receipts);
    if (got.head.seq<head.seq) continue;
    if (got.head.seq!==head.seq || got.head.hash!==head.hash) throw new ReplicaError({code:'diverged'});
    if (peer.pending) {
      const next=await peer.offer({limit});
      receipts.push(...next.rejected);
      if (next.packet.entries.length) {
        signal?.throwIfAborted();
        const reply=await log.append(next.packet);
        if (reply.status==='head_moved') raced++;
        continue;
      }
    }
    return {head:peer.head,pending:peer.pending,receipts,rounds:round,raced};
  }
  throw new ReplicaError({code:'round_limit',pending:peer.pending});
}
