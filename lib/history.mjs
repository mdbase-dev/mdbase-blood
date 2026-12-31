import {parse, stringify, formatReply} from './engine.mjs';
import {Collection} from './collection.mjs';

const format = 'mdbase-blood/record-history/1';
function run(engine,state,mutations,policy,entries) {
  const guard = policy!==undefined && mutations.some(m=>m?.stage==='submit');
  const reply = engine(entries ? {op:'history_log',input:{format,initial:state,mutations,entries}} : guard ? {op:'record_writes',state,mutations,policy}
    : {op:'record_history',state,mutations});
  if (!reply.valid) {
    if (reply.error?.code==='receipt_mismatch') throw Error('Receipt mismatch at mutation '+reply.index,{cause:reply});
    const at = reply.index===undefined ? 'initial state' : 'mutation '+reply.index;
    throw Error('History rejected at '+at+': '+formatReply(reply.error),{cause:reply});
  }
  return reply;
}

function sameValue(left,right) {
  if (left===right) return true;
  if (!left || !right || typeof left!=='object' || typeof right!=='object') return false;
  if (Array.isArray(left)!==Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length===Object.keys(right).length &&
    keys.every(key=>Object.hasOwn(right,key) && sameValue(left[key],right[key]));
}

export function change(ops,{source,stage,clock_ms,timezone,local_date,seed,conflict_mode,details,validation}){
  const mutation={ops:Array.isArray(ops)?ops:[ops]};
  for(const [k,v] of Object.entries({source,stage,clock_ms,timezone,local_date,seed,conflict_mode,details,validation})) {
    if(v!==undefined) mutation[k]=v;
  }
  return mutation;
}

// Inputs carry the exact clock and ID seed used by the planner. Nothing
// is read from the current environment when an archive is replayed.
export class RecordHistory {
  #engine;
  #initial;
  #state;
  #mutations = [];
  #entries = [];
  #paths;
  #policy;

  constructor(engine, state = {files:{}}, {admission='synced'}={}) {
    if (admission!=='synced' && admission!=='local') throw TypeError('Expected synced or local admission');
    this.#policy=admission;
    this.#engine = engine;
    this.#initial = this.#state = run(engine,state,[]).state;
  }
  get version() { return this.#entries.length; }
  checkpoint() { return structuredClone(this.#state); }
  collection(options) { return new Collection(this.#engine,this.#state.files,{mtimes:this.#state.mtimes,...options}); }
  current(id) {
    if (typeof id!=='string' || !Object.hasOwn(this.#state.ids,id)) return;
    const path = this.#state.ids[id];
    const row={id,path,document:this.#state.files[path]};
    if(this.#state.mtimes&&Object.hasOwn(this.#state.mtimes,path))row.mtime=this.#state.mtimes[path];
    return row;
  }
  deleted(id) {
    if (typeof id==='string' && Object.hasOwn(this.#state.tombstones,id)) {
      return {id,...this.#state.tombstones[id]};
    }
  }
  #file(id,entries) {
    if (typeof id==='string' && entries && Object.hasOwn(entries,id)) {
      return {id,...structuredClone(entries[id])};
    }
  }
  file(id) { return this.#file(id,this.#state.objects); }
  deletedFile(id) { return this.#file(id,this.#state.file_tombstones); }
  #at(path) {
    if (typeof path!=='string') throw new TypeError('Expected a path');
    const key = this.#engine({op:'path_key',path});
    if (!this.#paths) {
      const bindings = Object.entries(this.#state.ids);
      for (const [id,object] of Object.entries(this.#state.objects??{})) bindings.push([id,object.path]);
      const index = new Map();
      for (let i=0; i<bindings.length; i+=512) {
        const part = bindings.slice(i,i+512);
        const keys = this.#engine.batch(part.map(([,p])=>({op:'path_key',path:p})));
        part.forEach(([id],j)=>index.set(keys[j],id));
      }
      this.#paths = index;
    }
    return {key,holder:this.#paths.get(key)};
  }
  fileAt(path) { return this.file(this.#at(path).holder); }
  lookup(path) {
    const {key,holder}=this.#at(path);
    if (holder!==undefined) return this.current(holder);
    if (Object.hasOwn(this.#state.aliases,key)) return this.current(this.#state.aliases[key]);
  }
  checkSource(path,document) {
    if(typeof path!=='string'||!path||typeof document!=='string') throw TypeError('Expected a path and document');
    return this.#engine({op:'write_admission',policy:this.#policy,path,document});
  }
  preview(ops, options={}) {
    this.#checkVersion(options.ifVersion);
    const entry=change(ops,{source:'api',stage:'submit',details:true,...options});
    return run(this.#engine,this.#state,[entry],this.#policy).entries[0];
  }
  // The submitting host fixes the source and stage. Untrusted operations
  // must not select retrospective replay by supplying an option.
  submit(ops,options={}) {
    return this.append(ops,{details:true,...options,source:'api',stage:'submit'});
  }
  capture(ops,options={}) {
    return this.append(ops,{details:true,...options,source:'external',stage:'submit'});
  }
  append(ops,options={}) {
    return this.extend([change(ops,options)],options)[0];
  }
  #checkVersion(ifVersion) {
    if (ifVersion!==undefined && this.version!==ifVersion) {
      const error = {code:'concurrent_modification',details:{reason:'version',version:this.version}};
      throw Error('History version changed',{cause:{valid:false,error}});
    }
  }
  extend(mutations,{ifVersion}={}) {
    this.#checkVersion(ifVersion);
    return this.#extend(mutations,this.#policy);
  }
  #extend(mutations,policy,entries) {
    // Preserve the exact serialized input for reproducible replay. The
    // caller can mutate its original edits and returned receipts afterwards.
    const batch = parse(stringify({op:'record_history',mutations})).mutations;
    const result = run(this.#engine,this.#state,batch,policy,entries);
    const receipts = structuredClone(result.entries);
    this.#mutations = this.#mutations.concat(batch);
    this.#entries = this.#entries.concat(result.entries);
    this.#state = result.state;
    this.#paths = undefined;
    return receipts;
  }
  archive() {
    return structuredClone({format,initial:this.#initial,mutations:this.#mutations,entries:this.#entries});
  }
  serialize() { return formatReply(this.archive()); }
  static replay(engine,source,options) {
    const input = typeof source==='string' ? parse(source) : source;
    if (input?.format!==format || !input.initial || !Array.isArray(input.mutations) ||
        !Array.isArray(input.entries) || input.mutations.length!==input.entries.length) {
      throw TypeError('Expected a record history archive');
    }
    const history = new RecordHistory(engine,input.initial,options);
    history.#extend(input.mutations,undefined,input.entries);
    for (const [i,receipt] of history.#entries.entries()) {
      if (!sameValue(receipt,input.entries[i])) throw Error('Receipt mismatch at mutation '+i);
    }
    return history;
  }
}
