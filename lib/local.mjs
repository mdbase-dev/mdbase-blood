// Public, asynchronous collection API for real folders. For snapshot plans
// and previews use openDirectory from mdbase-blood/node instead.
import {Collection as Adapter} from './local-adapter.mjs';
import {parse,stringify} from './engine.mjs';

export class MdbaseError extends Error {
  constructor(code,message,help='',extra={}) {
    super(message);
    this.name='MdbaseError';
    this.code=code;
    this.help=help;
    if(extra.location!==undefined)this.location=extra.location;
    if(extra.details!==undefined)this.details=extra.details;
  }
}
function decode(text) {
  const reply=parse(text);
  if(reply.error){
    const {code,message,help,location,details,...rest}=reply.error;
    const extra=details===undefined && Object.keys(rest).length?rest:details;
    throw new MdbaseError(code,message,help,{location,details:extra});
  }
  return reply;
}
function asTarget(record) {
  if(typeof record?.id==='string')return {id:record.id};
  if(typeof record?.path==='string')return {path:record.path};
  return record;
}
function operation(input) {
  return input && Object.hasOwn(input,'target')?{...input,target:asTarget(input.target)}:input;
}

const internal=Symbol('collection');
export class Collection {
  #handle;
  constructor(token,handle,root) {
    if(token!==internal)throw TypeError('Use Collection.open or Collection.init');
    this.#handle=handle;
    Object.defineProperty(this,'root',{value:root,enumerable:true});
  }
  static async open(root,options={}) {
    return Collection.#attach(await Adapter.open(root,stringify(options)));
  }
  static async init(root,init={},options={}) {
    return Collection.#attach(await Adapter.init(root,stringify(init),stringify(options)));
  }
  static async #attach(text) {
    const connection=Adapter.attach(decode(text).__channel);
    try {
      const root=decode(await connection.call('root','{}')).ok;
      return new Collection(internal,connection,root);
    } catch(e) {
      await connection.close();
      throw e;
    }
  }
  async #request(name,input={}) {
    return decode(await this.#handle.call(name,stringify(input))).ok;
  }
  get(target) { return this.#request('get',{target:asTarget(target)}); }
  document(target) { return this.#request('document',{target:asTarget(target)}); }
  query(query={}) { return this.#request('query',{query}); }
  async #apply(op) { return (await this.#request('apply',{ops:[op]}))[0]; }
  create(input) { return this.#apply({...input,op:'create'}); }
  update(target,input) { return this.#apply({...input,op:'update',target:asTarget(target)}); }
  replace(target,document,options={}) {
    return this.#apply({...options,op:'replace',target:asTarget(target),document});
  }
  rename(target,to,options={}) {
    return this.#apply({...options,op:'rename',target:asTarget(target),to});
  }
  async delete(target,options={}) {
    await this.#apply({...options,op:'delete',target:asTarget(target)});
  }
  async batch(ops) { return this.#request('batch',{ops:Array.isArray(ops)?ops.map(operation):ops}); }
  validate() { return this.#request('validate'); }
  validateOne(target) { return this.#request('validate_one',{target:asTarget(target)}); }
  types() { return this.#request('types'); }
  catalog() { return this.#request('catalog'); }
  links(target) { return this.#request('links',{target:asTarget(target)}); }
  changes(cursor) { return this.#request('changes',{cursor}); }
  holds() { return this.#request('holds'); }
  async resolveHold(id,resolution) { await this.#request('resolve_hold',{...resolution,id}); }
  scanReport() { return this.#request('scan_report'); }
  status() { return this.#request('status'); }
  async rescan() { await this.#request('rescan'); }
  settle(maxWaitMs=5000) { return this.#request('settle',{maxWaitMs}); }
  async close() { decode(await this.#handle.close()); }
  [Symbol.asyncDispose]() { return this.close(); }
}
