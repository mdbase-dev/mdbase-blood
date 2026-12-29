import { formatReply } from './engine.mjs';

const writes = new Set(['create', 'update', 'save', 'rename', 'delete', 'batch', 'create_contract_record', 'update_contract_record']);
const timed = new Set([...writes, 'query', 'execute_base', 'explain_base', 'execute_view', 'evaluate_cel', 'evaluate_workflow_input']);

function randomSeed() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
}

// Sequential pulls preserve backpressure. A completed cursor stays terminal.
export async function* queryPages(db, input) {
  const query=structuredClone(input);
  let after;
  do {
    const row=await db.page(query,after);
    after=row.meta.next_cursor===null?null:structuredClone(row.meta.next_cursor);
    yield row;
  } while(after!==null);
}

// Keep the source files in the host, so Native and WebAssembly see identical
// inputs. The result contains only the writes, including null tombstones.
export function prepareOperations(operations, { now = () => new Date().toISOString(), seed = randomSeed } = {}) {
  const rows = Array.isArray(operations) ? operations : [operations];
  if (!rows.length || rows.some(row => !row || typeof row.op !== 'string')) throw new TypeError('Expected collection operations');
  let instant;
  return rows.map(row => {
    const operation = { ...row };
    const starter = row.op === "assess_collection_setup" && row.records?.length;
    if ((starter || timed.has(row.op) || (row.op==='query_page' && row.after===undefined)) && !Object.hasOwn(row, 'clock') && !Object.hasOwn(row, 'now')) operation.clock = instant ??= now();
    if ((starter || writes.has(row.op)) && !Object.hasOwn(row, 'seed')) operation.seed = seed();
    return operation;
  });
}

// Keep app data apart from the installer's ephemeral choices. Only copy
// explicit guard and lifecycle fields back out of a full collection review.
export function setupRequest(op, declaration, options, review) {
  const target = Object.hasOwn(declaration,'manifest_version') ? 'application' : 'setup';
  const request = {op,[target]:declaration};
  const copy = (from, fields) => {
    for (const field of fields) if (Object.hasOwn(from,field)) request[field]=from[field];
  };
  if (op === 'apply_collection_setup') {
    if (review?.scope !== 'collection' || !review.confirmation) throw new TypeError('Expected a full setup review');
    copy(review.confirmation,['clock','now','timezone','seed','adopt','assessment_digest','collection_revision','provision_digest']);
    copy(options,['records','dry_run']);
  } else copy(options,['clock','now','timezone','seed','adopt','records']);
  return request;
}

export function plan(engine, files, operations, options) {
  const input = prepareOperations(operations, options);
  const reply = engine({op:'collection', files, mtimes:options?.mtimes, operations:[{op:'describe'}, ...input]});
  const [catalog, ...results] = reply.results;
  const valid = catalog.valid && results.length === input.length && results.every(item => item.valid !== false && !item.error);
  return {valid, catalog, results, changes:reply.changes};
}

// Migration can read a rejected 0.2 catalog. It has a separate entry point
// so a failing 0.3 collection cannot be made writable with a general flag.
export function migrationPlan(engine, files, {mode='analyze',review,task_contract,replace_random}={}) {
  if (!['analyze','apply','restore'].includes(mode)) throw TypeError('Unknown migration mode');
  if (mode==='analyze' && review) throw TypeError('Use apply or restore with a review');
  if (mode==='restore' && task_contract!==undefined) throw TypeError('Unexpected contract for restore');
  if (replace_random!==undefined && (mode==='restore'||!['uuid','ulid'].includes(replace_random)))
    throw TypeError('Use replace_random uuid or ulid for analysis or apply');
  if (mode!=='analyze' && (review?.mode!=='analyze'||!review.valid||!review.confirmation))
    throw TypeError('Expected a valid migration analysis');
  const request={op:'migration',mode,files};
  if (review) request.confirmation=review.confirmation;
  if (task_contract!==undefined) request.task_contract=task_contract;
  if (replace_random!==undefined) request.replace_random=replace_random;
  return engine(request);
}

export function nextFiles(files, reply) {
  if (!reply.valid) throw new Error('Cannot commit an invalid plan', {cause:reply});
  const next = Object.assign(Object.create(null), files);
  for (const [path, value] of Object.entries(reply.changes)) {
    if (value === null) delete next[path];
    else if (typeof value === 'string') next[path] = value;
    else throw new TypeError('Invalid content for ' + path);
  }
  return next;
}

export function decodeTypePack(engine,provision) {
  const {results:[bundle]}=engine({op:'collection',operations:[{op:'type_pack_bundle',provision}]});
  if (!bundle?.valid) throw new Error(bundle?.error?.message??'Invalid type pack provision',{cause:bundle});
  return {pack:bundle.pack,assets:bundle.assets};
}

export class Collection {
  #engine;
  #files;
  #options;

  constructor(engine, files = {}, options = {}) {
    this.#engine = engine;
    this.#files = Object.assign(Object.create(null),files);
    this.#options = {...options,mtimes:structuredClone(options.mtimes)};
  }

  snapshot() { return { ...this.#files }; }
  snapshotWithTimes() {
    return {files:this.snapshot(),mtimes:Object.fromEntries(Object.entries(this.#options.mtimes??{}).filter(
      ([path,ms])=>ms!=null&&Object.hasOwn(this.#files,path)))};
  }
  plan(operations) { return plan(this.#engine, this.#files, operations, this.#options); }

  // Missing or invalid arguments never apply a prefix of the operation list.
  run(operations) {
    const reply = this.plan(operations);
    if (reply.valid) {
      if(this.#options.mtimes){
        for(const [path,source] of Object.entries(reply.changes)){
          if(this.#files[path]!==source)delete this.#options.mtimes[path];
        }
      }
      this.#files = nextFiles(this.#files, reply);
    }
    return reply;
  }

  execute(operation) {
    const reply = this.run(operation);
    if (!reply.valid) {
      const error = reply.results[0]?.error ?? reply.catalog.diagnostics[0] ?? reply.results[0]?.diagnostics?.[0];
      throw new Error('mdbase ' + operation.op + ' failed: ' + formatReply(error ?? 'invalid response'), {cause:reply});
    }
    return reply.results[0];
  }

  read(path) { return this.execute({op:'read', path}); }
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
  explain(query = {}) { return this.execute({...query, op:'explain_query'}); }
  page(query = {}, after) { return this.execute({...query, op:'query_page', after}); }
  pages(query = {}) { return queryPages(this,query); }
  profile(query = {}) { return this.execute({...query, op:'query_profile'}); }
  indexManifest(options = {}) { return this.execute({...options, op:'index_manifest'}); }
  indexRows(options = {}) { return this.execute({...options, op:'index_rows'}); }
  indexKeys(entries, max_bytes) { return this.execute({op:'index_keys', entries, max_bytes}); }
  query(query = {}) { return this.execute({...query, op:'query'}); }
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
}

