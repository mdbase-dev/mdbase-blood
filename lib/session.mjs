import { parse, stringify, formatReply } from './engine.mjs';
import { prepareOperations, setupRequest, queryPages } from './collection.mjs';
import { instantiate, reserveSessionPages } from './wasm.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal:true });
const limit = 128 * 1024 * 1024;

export function assertOk(result, op) {
  if (result.valid) return;
  const detail = result.error ?? result.results?.[0]?.error ?? result.catalog?.diagnostics?.[0]
    ?? result.results?.[0]?.diagnostics?.[0] ?? 'invalid response';
  throw new Error('mdbase ' + op + ' failed: ' + formatReply(detail), { cause:result });
}

// Both transports process commands in order. The version belongs to the
// engine, so independently queued conditional writes can never both commit.
export class Session {
  #transport;
  #options;
  #version = 0;
  #catalog;
  #closed;

  constructor(transport, options) {
    this.#transport = transport;
    this.#options = options;
  }
  get version() { return this.#version; }
  get catalog() { return structuredClone(this.#catalog); }

  async send(request) {
    if (this.#closed) throw new Error('Session is closed');
    const message = request[folderColumns] ? JSON.stringify(request) : stringify(request);
    const result = parse(await this.#transport.command(message));
    if (typeof result.version !== 'number' && typeof result.version !== 'bigint') throw new Error('Invalid engine reply');
    this.#version = result.version;
    if (result.catalog && result.valid) this.#catalog = structuredClone(result.catalog);
    return result;
  }

  async snapshot() {
    const reply = await this.send({action:'snapshot'});
    assertOk(reply, 'snapshot');
    return reply.files;
  }
  async snapshotWithTimes() {
    const reply=await this.send({action:'snapshot',include_mtimes:true});
    assertOk(reply, 'snapshot');
    return {files:reply.files,mtimes:reply.mtimes};
  }
  sync(changes, { ifVersion, mtimes } = {}) {
    return this.send({ action:'sync', changes, mtimes, if_version:ifVersion });
  }
  observe(changes, { ifVersion, previousIds, fileIds, mtimes } = {}) {
    const watch = {
      id:'watch_' + globalThis.crypto.randomUUID(),
      observed_at:this.#options.now?.() ?? new Date().toISOString(),
      previous_ids:previousIds, file_ids:fileIds,
    };
    return this.send({ action:'sync', changes, mtimes, if_version:ifVersion, watch });
  }
  plan(operations, { ifVersion } = {}) {
    return this.send({ action:'plan', operations:prepareOperations(operations, this.#options), if_version:ifVersion });
  }
  run(operations, { ifVersion } = {}) {
    return this.send({ action:'run', operations:prepareOperations(operations, this.#options), if_version:ifVersion });
  }
  async execute(operation, options) {
    const reply = await this.run(operation, options);
    assertOk(reply, operation.op);
    return reply.results[0];
  }
  read(path) { return this.execute({op:'read', path}); }
  explain(query = {}) { return this.execute({...query, op:'explain_query'}); }
  page(query = {}, after) { return this.execute({...query, op:'query_page', after}); }
  pages(query = {}) { return queryPages(this,query); }
  profile(query = {}) { return this.execute({...query, op:'query_profile'}); }
  indexManifest(options = {}) { return this.execute({...options, op:'index_manifest'}); }
  indexRows(options = {}) { return this.execute({...options, op:'index_rows'}); }
  indexKeys(entries, max_bytes) { return this.execute({op:'index_keys', entries, max_bytes}); }
  query(query = {}) { return this.execute({...query, op:'query'}); }
  getContract(path, selection) { return this.execute({...selection,op:'get_contract',path}); }
  mapContractWrite(selection, fields, options = {}) {
    return this.execute({...options,...selection,op:'map_contract_write',fields});
  }
  createContractRecord(path, selection, fields, options = {}) {
    return this.execute({...options,...selection,op:'create_contract_record',path,fields});
  }
  updateContractRecord(path, selection, fields, options = {}) {
    return this.execute({...options,...selection,op:'update_contract_record',path,fields});
  }
  assessSetup(declaration, options = {}) {
    return this.execute(setupRequest('assess_collection_setup',declaration,options));
  }
  assessDefinitions(declaration, options = {}) {
    return this.execute(setupRequest('assess_collection_resources',declaration,options));
  }
  applySetup(declaration, review, options = {}) {
    return this.execute(setupRequest('apply_collection_setup',declaration,options,review));
  }
  assessTypePack({pack,assets}, options = {}) {
    return this.execute({...options,op:'assess_type_pack',pack,assets});
  }
  applyTypePack({pack,assets}, assessment_digest, options = {}) {
    return this.execute({...options,op:'apply_type_pack',pack,assets,assessment_digest});
  }
  inspectCatalog() { return this.execute({op:'catalog'}); }
  newTypeFile(doc) { return this.execute({op:'new_type_file',doc}); }
  createType(doc, options = {}) { return this.execute({...options,op:'create_type',doc}); }
  listResources() { return this.execute({op:'list_resources'}); }
  readResource(path) { return this.execute({op:'read_resource',path}); }
  putResource(path, doc, options = {}) { return this.execute({...options,op:'resource_put',path,doc}); }
  deleteResource(path, options = {}) { return this.execute({...options,op:'resource_delete',path}); }
  editResources(operations, options = {}) { return this.execute({...options,op:'resource_batch',operations}); }
  listBases(options = {}) { return this.execute({...options, op:'list_bases'}); }
  executeBase(path, options = {}) {
    return this.execute({property_types:{}, ...options, op:'execute_base', path});
  }
  explainBase(path, options = {}) {
    return this.execute({property_types:{}, ...options, op:'explain_base', path});
  }
  create(path, frontmatter, body = '') { return this.execute({op:'create', path, frontmatter, body}); }
  update(path, patch, options = {}) { return this.execute({...options, op:'update', path, patch}); }
  mergeStrategies(path, fields) { return this.execute({op:'record_merge_strategies',path,fields}); }
  previewMerge(path, base, document, options = {}) {
    return this.execute({...options, op:'preview_merge', path, base:{path:base.path, document:base.document, revision:base.revision}, document});
  }
  save(path, base, document, options = {}) {
    return this.execute({...options, op:'save', path, base:{path:base.path, document:base.document, revision:base.revision}, document});
  }
  rename(from, to, options = {}) { return this.execute({...options, op:'rename', from, to}); }
  delete(path, options = {}) { return this.execute({...options, op:'delete', path}); }

  close() { return this.#closed ??= Promise.resolve(this.#transport.close()); }
  async [Symbol.asyncDispose]() { await this.close(); }
}

// Internal observations contain only names, UTF-8 source strings and safe
// millisecond timestamps. User edits and history requests still go through
// the lossless integer codec.
export const folderColumns = Symbol('observation');
export const folderBytes = Symbol('observed bytes');
export const initialHistory = Symbol('history');
export const initialReplica = Symbol('replica');
export async function startSession(transport, files, options) {
  const {[initialHistory]:history,[initialReplica]:replica,...settings}=options;
  const session = new Session(transport, settings);
  try {
    const opening=replica?{...replica.request,action:'replica_open'}:
      history ? {action:'history_open',state:history,policy:settings.admission??'synced'} : {action:'open', files, mtimes:settings.mtimes};
    if(history?.[folderColumns])opening[folderColumns]=true;
    const frame=history?.[folderBytes];
    const first=frame?parse(await transport.folder(frame)):await session.send(opening);
    if(frame&&first.version!==0)throw new Error('Invalid initial folder version');
    assertOk(first, 'open');
    if(replica)replica.response=first;
    return session;
  } catch (err) {
    await session.close();
    throw err;
  }
}

// A host may own several isolated sessions backed by the same instance.
// A command queues exactly one reply in Blood. Size probing never replays it.
export async function wasmSessions(bytes) {
  return sessionFactory(await instantiate(bytes));
}

export function sessionFactory({e, alloc}) {
  let liveFiles = 0;
  return async (files = {}, options = {}) => {
    const initialFiles = Object.keys(files ?? {}).length;
    reserveSessionPages(e.memory, liveFiles + initialFiles, options[initialHistory]?.[folderColumns]);
    const transport = wasmTransport({e, alloc}, () => { liveFiles -= initialFiles; });
    liveFiles += initialFiles;
    return startSession(transport, files, options);
  };
}

// Keep the original JSON tokens intact when a native caller supplies a
// serialized operation. In particular, never route 64-bit values through JS.
export function wasmTransport({e, alloc}, onClose = () => {}) {
  const id = e.mdbase_session_new();
  if (!id) throw new Error('Failed to allocate a Blood session');
  let closed = false;
  function request(fn,parts) {
      if (closed) throw new Error('Closed Blood session');
      const bytes=parts.reduce((n,part)=>n+part.byteLength,0);
      if (bytes > limit) throw new RangeError('Input exceeds 128 MiB');
      const src = alloc(bytes);
      let count;
      try {
        const region=new Uint8Array(e.memory.buffer,src,bytes);
        let at=0;
        for(const part of parts){region.set(part,at);at+=part.byteLength;}
        count = Number(fn(id, src, bytes));
      } finally {
        e.blood_free(src, bytes);
      }
      if (!count || count > 0x7fffffff) throw new Error('Session rejected command or response too large');
      const dest = alloc(count);
      try {
        if (Number(e.mdbase_session_output(id, dest, count)) !== count) throw new Error('Invalid session output');
        return decoder.decode(new Uint8Array(e.memory.buffer, dest, count));
      } finally {
        e.blood_free(dest, count);
      }
  }
  return {
    folder(parts) { return request(e.mdbase_session_folder,parts); },
    command(message) { return request(e.mdbase_session_command,[encoder.encode(message)]); },
    close() { if (!closed) { closed = true; onClose(); e.mdbase_session_close(id); } }
  };
}

export async function openWasmSession(bytes, files, options) {
  return (await wasmSessions(bytes))(files, options);
}
