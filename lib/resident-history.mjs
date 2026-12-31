import {change} from './history.mjs';
import {queryPages} from './collection.mjs';
import {wasmSessions,initialHistory,assertOk} from './session.mjs';

// A single authoritative state stays in the Blood session. No events are
// kept in JavaScript unless the caller chooses to save the returned receipts.
export const replayReceipts=Symbol('replayReceipts');
class HistorySession {
  #session;
  constructor(session) { this.#session=session; }
  get version() { return this.#session.version; }
  async #request(request) {
    const reply=await this.#session.send(request);
    assertOk(reply,request.action);
    return reply;
  }
  async checkpoint({ifVersion}={}) {
    return (await this.#request({action:'history_checkpoint',if_version:ifVersion})).state;
  }
  async holder(id) { return (await this.#request({action:'history_holder',id})).current; }
  async deleted(id) { return (await this.#request({action:'history_holder',id})).deleted; }
  async lookup(path) { return (await this.#request({action:'history_holder',path})).current; }
  async preview(ops,options={}) {
    const entry=change(ops,{source:'api',stage:'submit',details:true,...options});
    const reply=await this.#request({action:'history_plan',mutations:[entry],if_version:options.ifVersion});
    return reply.entries[0];
  }
  async append(ops,options={}) { return (await this.extend([change(ops,options)],options))[0]; }
  submit(ops,options={}) {
    return this.append(ops,{details:true,...options,source:'api',stage:'submit'});
  }
  capture(ops,options={}) {
    return this.append(ops,{details:true,...options,source:'external',stage:'submit'});
  }
  async extend(mutations,{ifVersion}={}) {
    return (await this.#request({action:'history_append',mutations,if_version:ifVersion})).entries;
  }
  // Used by the SQLite log during recovery only. New edits always use
  // history_append, with the open session's policy and current planner.
  async [replayReceipts](mutations,entries) {
    return (await this.#request({action:'history_replay',mutations,entries})).entries;
  }
  // Project onto the live records. Only typed mutations may modify them.
  plan(operations,options) { return this.#session.plan(operations,options); }
  async #inspect(op) {
    const reply=await this.plan(op);
    assertOk(reply,op.op);
    return reply.results[0];
  }
  read(path) { return this.#inspect({op:'read',path}); }
  page(query = {}, after) { return this.#inspect({...query, op:'query_page', after}); }
  pages(query = {}) { return queryPages(this,query); }
  profile(query = {}) { return this.#inspect({...query, op:'query_profile'}); }
  indexManifest(options = {}) { return this.#inspect({...options, op:'index_manifest'}); }
  indexRows(options = {}) { return this.#inspect({...options, op:'index_rows'}); }
  indexKeys(entries, max_bytes) { return this.#inspect({op:'index_keys', entries, max_bytes}); }
  explain(query={}) { return this.#inspect({...query,op:'explain_query'}); }
  query(query={}) { return this.#inspect({...query,op:'query'}); }
  executeBase(path,options={}) { return this.#inspect({property_types:{},...options,op:'execute_base',path}); }
  explainBase(path,options={}) { return this.#inspect({property_types:{},...options,op:'explain_base',path}); }
  close() { return this.#session.close(); }
  async [Symbol.asyncDispose]() { await this.close(); }
}

export function historyFactory(open) {
  return async (state={files:{}},options={})=>{
    if (!state?.files) throw new TypeError('Expected a history checkpoint');
    const session=await open(state.files,{...options,[initialHistory]:state});
    return new HistorySession(session);
  };
}
export async function wasmHistories(bytes) { return historyFactory(await wasmSessions(bytes)); }
export async function openWasmHistory(bytes,state,options) { return (await wasmHistories(bytes))(state,options); }
