/** A value that crosses the Blood boundary. Pass bigint outside the safe integer range. */
export type Value = string | number | bigint | boolean | null | Value[] | Fields;
export type Fields = { [field: string]: Value };
export type Files = Record<string, string>;
export type Changes = Record<string, string | null>;
export type Version = number | bigint;
export type Source = WebAssembly.Module | ArrayBuffer | ArrayBufferView;
export type Replay = (ndjson: string | Uint8Array) => Uint8Array;
export type ModificationTimes = Record<string,number | bigint | null>;
export interface TimedSnapshot { files: Files; mtimes: ModificationTimes }
export interface Options {
  /** Last observed byte change per path, in Unix milliseconds. */
  mtimes?: ModificationTimes;
  now?: () => string;
  seed?: () => string;
}
export interface CheckVersion { ifVersion?: Version }
export interface Diagnostic {
  code: string;
  message?: string;
  path?: string;
  detail?: string;
  location?: string;
  details?: Value;
  reason?: string;
  [field: string]: unknown;
}
export interface Catalog {
  valid: boolean;
  types: string[];
  types_folder: string;
  contracts_folder: string;
  record_extensions: string[];
  records: number;
  resources: number;
  diagnostics: Diagnostic[];
  invalid_records?: number;
}
export interface Note {
  valid: true;
  path: string;
  types: string[];
  frontmatter: Fields;
  effective_frontmatter: Fields;
  body: string;
  document: string;
  revision: string;
  body_revision: string;
  diagnostics: Diagnostic[];
}
export interface LinkEdit {
  path: string;
  old_value: string;
  new_value: string;
  location: string;
}
export interface Written extends Note {
  frontmatter_changed: string[];
  references_updated: LinkEdit[];
  broken_links: Fields[];
}
export interface Deleted {
  valid: true;
  deleted: true;
  path: string;
  diagnostics: Diagnostic[];
  references_updated: LinkEdit[];
  broken_links: Fields[];
}
export interface ContractSelection {
  contract: string;
  /** Exact registered contract version. */
  version: string;
  type?: string;
}
export interface ContractMetadata {
  valid: true;
  type: string;
  contract_digest: string;
  implementation_digest: string;
}
export interface ContractRecord extends ContractMetadata {
  path: string;
  revision: string;
  fields: Fields;
}
export interface ContractWritePlan extends ContractMetadata {
  path?: string;
  revision?: string;
  patch: Fields;
  unset: string[];
  /** An omitted observed member denotes a previously absent local key. */
  base: {key: string; observed?: Value}[];
}
export interface WrittenContract extends Written {
  contract_record: ContractRecord;
  mapping: ContractWritePlan;
  dry_run?: true;
}
export interface ContractRemovalOptions {
  unset?: readonly string[];
  promote?: boolean;
}
export interface ContractMappingOptions extends ContractRemovalOptions { path?: string }
export interface ContractCreateOptions {
  if_contract_digest?: string;
  if_implementation_digest?: string;
  body?: string;
  dry_run?: boolean;
  clock?: string;
  seed?: string;
}
export interface ContractUpdateOptions extends ContractCreateOptions, ContractRemovalOptions, MoveOptions {}
export type TypePackProvision =
  | { manifest: Fields; resources: readonly { source: string; document: string }[]; provides?: readonly Fields[] }
  | { manifest: string; sources: Readonly<Files> };
export function decodeTypePack(engine: Engine, provision: string | TypePackProvision): TypePack;
export interface TypePack { pack: string; assets: Readonly<Files> }
export interface PackOptions {
  installed_by?: string;
  target_overrides?: Readonly<Record<string,string>>;
  adopt?: Readonly<Record<string,string>>;
  preserve_seed_targets?: readonly string[];
  allow_downgrade?: boolean;
}
export type PackAction = 'adopt' | 'create' | 'update' | 'delete' | 'conflict' | 'unchanged' | 'preserve';
export interface PackResource {
  kind: 'type' | 'contract' | 'schema';
  mode: 'seed' | 'managed';
  source: string;
  target: string;
  action: PackAction;
  live: string | null;
  result: string | null;
  reason: boolean;
  message?: string;
  in_use: boolean;
  reviewed_merge: boolean;
  requires_manual_resolution: boolean;
  replaceable: boolean;
  origin_digest?: string;
  upgrade_baseline_digest?: string;
  upgrade_baseline_version?: number | null;
}
export interface PackAssessment {
  valid: true;
  pack: { id: string; version: string; digest: string };
  applicable: boolean;
  assessment_digest: string;
  status: 'install' | 'current' | 'reconfigure' | 'upgrade' | 'downgrade' | 'conflict';
  target_overrides: Record<string,string>;
  resources: PackResource[];
  actions: PackAction[];
  lock_action: 'create' | 'update' | 'unchanged';
  lock_digest: string;
  issues: Diagnostic[];
  staged_catalog: Catalog;
}
export interface PackApplication extends PackAssessment {
  applicable: true;
  implementations: number;
  backups?: Record<string,string>;
}
export type SetupScalar = null | boolean | string | number;
export interface SetupRequirement {
  id: string;
  path: string;
  predicate: 'contains';
  value: SetupScalar;
}
export interface SetupProvision {
  requirement: string;
  path: string;
  operation: 'set_add';
  value: SetupScalar;
}
export interface SetupDeclaration {
  application_id: string;
  declaration_digest: string;
  requirements?: { configuration?: readonly SetupRequirement[] };
  provisions?: {
    configuration?: readonly SetupProvision[];
    type_packs?: readonly (Extract<TypePackProvision,{manifest:Fields}> |
      {provision: Extract<TypePackProvision,{manifest:Fields}>; options?: {installed_by: string}})[];
  };
}
export interface ApplicationManifest {
  manifest_version: number;
  id: string;
  requirements: { [name: string]: unknown };
  provisions?: { [name: string]: unknown };
  [key: string]: unknown;
}
export type SetupSource = SetupDeclaration | ApplicationManifest;
export interface Starter { path: string; document: string; id?: string }
export interface SetupOptions {
  records?: readonly Starter[];
  adopt?: Readonly<Record<string,string>>;
  clock?: string;
  seed?: string;
  timezone?: string;
}
export interface SetupReview {
  configuration: Array<{requirement: string; path: string; action: 'add'|'conflict'; value: SetupScalar}>;
  packs: Array<{id: string; version: string; installedVersion: string|null; status: PackAssessment['status'];
    resources: Array<Pick<PackResource,'target'|'kind'|'mode'|'action'> &
      {installed: boolean; currentDigest?: string; reason?: string}>}>;
  staged: Array<{path: string; document: string}>;
}
export interface SetupComponents {
  valid: true;
  application_id: string;
  declaration_digest: string;
  provision_digest: string;
  configuration_digest: string;
  assessment_digest: string;
  applicable: boolean;
  type_packs: Array<PackAssessment['pack'] & {assessment_digest:string; applicable:boolean}>;
  review: SetupReview;
  adoptable: Record<string,string>;
}
export interface DefinitionAssessment extends SetupComponents {
  scope: 'resources';
  resource_inventory_digest: string;
  resource_changes: Changes;
}
export interface SetupAssessment extends SetupComponents {
  scope: 'collection';
  status: 'current'|'setup'|'conflict';
  collection_revision: string;
  confirmation: {collection_revision: string; assessment_digest: string; provision_digest: string} &
    Omit<SetupOptions,'records'>;
  has_changes: boolean;
  diagnostics: Diagnostic[];
  configuration: {applicable:boolean; document:string|null; source_digest:string|null; assessment_digest:string; configuration:Fields[]};
  packs: Array<PackAssessment & {backups?: Record<string,string>}>;
  records: Array<{path:string; action:'create'|'skip'}>;
  files: Array<{path:string; action:'retain'|'promote'|'backup'; diagnostic:string|null; source:string|null}>;
  operations: Array<{op:string; path:string; before?:string|null; after?:string|null; id?:string; if_revision?:string}>;
  extensions: string[];
  contributors: number;
  pack_receipt: boolean;
}
export interface ApplySetupOptions extends ResourceOptions { records?: readonly Starter[] }
export interface CatalogInfo extends Catalog {
  config_valid: boolean;
  contracts: Array<{id: string; version: string; path: string; digest: string}>;
  implementations: Array<{contract: string; version: string; type: string; digest: string}>;
}
export interface NewTypeFile { valid: true; name: string; path: string }
export type CreatedType = NewTypeFile & ResourceResult;
export interface ResourceHeader {
  path: string;
  kind: 'config' | 'type' | 'contract' | 'schema' | 'receipt' | 'asset';
  bytes: number;
  revision: string;
}
export interface Resource extends ResourceHeader { valid: true; document: string }
export interface ResourceList { valid: true; resources: ResourceHeader[] }
export interface ResourceOptions { dry_run?: boolean }
export interface ResourceDeleteOptions extends ResourceOptions { base_revision?: string }
export type ResourceCondition =
  { must_not_exist: true; base_revision?: never } | { must_not_exist?: false; base_revision?: string };
export type ResourcePutOptions = ResourceOptions & ResourceCondition;
export type ResourceEdit =
  | ({ op: 'resource_put'; path: string; doc: string } & ResourceCondition)
  | { op: 'resource_delete'; path: string; base_revision?: string };
export interface ResourceChange {
  op: 'resource_put' | 'resource_delete';
  path: string;
  changed: boolean;
  previous_revision?: string;
  revision?: string;
}
export interface ResourceResult {
  valid: true;
  dry_run?: true;
  results: ResourceChange[];
  catalog: Catalog;
}
export interface Conditional { if_revision?: string }
export interface UpdateOptions extends Conditional {
  body?: string;
  clock?: string;
  seed?: string;
}
export interface MoveOptions extends Conditional { update_refs?: boolean }
export type MergeStrategy = 'conflict' | 'max' | 'min' | 'union';
export interface MergeStrategies { strategies: Record<string,MergeStrategy> }
export interface MergeOptions extends Conditional { to?: string }
export type MergeSide = {value:Value} | {missing:true} | {text:string};
export interface MergeConflict {
  kind: 'field' | 'frontmatter' | 'body' | 'path';
  field: string | null;
  base: MergeSide;
  first: MergeSide;
  second: MergeSide;
}
export interface MergeResult { path: string; document: string; conflicts: MergeConflict[] }
export interface MergePreview extends MergeResult { valid: true; current_revision: string; digest: string }
export interface MergeResolution { digest: string; choices: readonly ('current' | 'incoming')[] }
export interface SaveOptions extends MoveOptions, MergeOptions { clock?: string; seed?: string; resolution?: MergeResolution }
export interface EditorBase { path: string; document: string; revision?: string }
export interface Order { field: string; direction?: 'asc' | 'desc' }
export interface Summary extends Order { name?: string; function: string }
export type Expressions = Record<string, string | { expr: string }>;
export interface Query {
  types?: readonly string[];
  where?: string;
  select?: readonly (string | { name: string; expr: string })[];
  order_by?: readonly Order[];
  group_by?: readonly Order[];
  summaries?: readonly Summary[];
  summary_functions?: Expressions;
  projections?: Expressions;
  include_body?: boolean;
  offset?: number | bigint;
  limit?: number | bigint;
  clock?: string;
  timezone?: string;
  context?: { this: { path: string } };
  'x-blood-index'?: boolean;
  'x-blood-candidates'?: boolean;
  /** For query(), evaluate every record without order caches, scalar shortcuts, lookup postings or SQL. */
  'x-blood-full-scan'?: boolean;
  [extension: `x-${string}`]: unknown;
}
export type CandidateField = {source:'path'} | {source:'persisted'; keys:string[]};
export type Candidate =
  | {kind:'all' | 'none'}
  | {kind:'and' | 'or'; terms:Candidate[]}
  | {kind:'not'; term:Candidate}
  | {kind:'type'; name:string}
  | {kind:'folder'; folder:string}
  | {kind:'compare'; field:CandidateField; operator:'eq'|'ne'|'lt'|'le'|'gt'|'ge';
     value:string | boolean; pruning:'exact'|'iso_date'}
  | {kind:'folded_contains'; field:CandidateField; needle:string}
  | {kind:'body_contains'; text:string; case_insensitive:boolean}
  | {kind:'links_to'; keys:string[]};
/** Version 2 uses lowercase hex for SQL BLOB bytes, separate from the kind. */
export type IndexKey =
  | {kind:1|2|3|4|5|6|255;key:string;temporal?:0|1|2}
  | {path_key:string}
  | {error:'invalid'|'too_wide'};
export type IndexEntry =
  | {value?:Value;path?:readonly string[];types?:readonly string[]}
  | {mtime:Version|null}
  | {segments:readonly string[]}
  | {kind:number;key:string};
export type IndexKeys = {valid:true;version:2;keys:IndexKey[]};
export interface IndexOptions {
  fields?: readonly string[];
  preferred?: readonly string[];
  max_fields?: number;
  max_bytes?: number;
  body?: boolean;
}
export interface IndexRowsOptions extends IndexOptions {
  offset?: number;
  limit?: number;
  paths?: readonly string[];
  generation?: string;
}
export interface IndexManifest {
  valid: true;
  generation: string;
  version: 2;
  projection_version: 5;
  sem: [1,3];
  columns: {name:string; source:0; path_key:string}[];
  body: boolean;
  max_bytes: number;
  records: number;
}
export type IndexAtom = Extract<IndexKey,{kind:number}>;
export type OmittedCell = {error:'too_wide'};
export interface ProjectedRow {
  path: string;
  types: string[];
  fields: (IndexAtom|OmittedCell)[];
  mtime: IndexAtom;
  body?: string | OmittedCell;
}
export interface IndexRows extends IndexManifest {
  rows: ProjectedRow[];
  absent: string[];
  next_offset: number | null;
}
export type IndexColumn = {source:'path'|'mtime'}|{source:'effective';keys:[string]};
export type IndexPredicate =
  | {kind:'all'|'none'}
  | {kind:'and'|'or'; terms:IndexPredicate[]}
  | {kind:'not'; term:IndexPredicate}
  | {kind:'body_contains'; text:string}
  | {kind:'compare'; column:IndexColumn; operator:'lt'|'le'|'gt'|'ge'|'eq';value:Extract<IndexKey,{kind:number}>};
export type QueryProfile =
  | {valid:true;supported:false;reason:'expression'|'types'|'field'|'budget'|'order'}
  | {valid:true;supported:true;types:string[];predicate:IndexPredicate;diagnostics_exact:boolean;
     order:{direction:'asc'|'desc';column:IndexColumn}[]};
export interface QueryExplanation {
  valid:true;
  candidate:Candidate;
  exact:boolean;
  requirements:{body:boolean; links:boolean; effective:boolean;
    context:boolean; time_dependent:boolean; mtime:boolean};
}
export interface QueryRow {
  path: string;
  values?: Fields;
  body?: string;
}
/** A local checkpoint. Treat as opaque and keep it with the original query. */
export interface QueryCursor {
  stamp:{version:2;head_seq:Version;generation:string;catalog_hash:string;query_hash:string;
    clock:{instant:string|null;local_date:string;timezone:string}};
  path:string;
  keys:Extract<IndexKey,{kind:number}>[];
  digest:string;
}
export type QueryPage = QueryResult & {meta:{
  next_cursor:QueryCursor|null;
  'x-blood-page'?:{mode:'build'|'reuse';evaluated:number};
}};
export interface QueryResult {
  valid: true;
  paths: string[];
  results: QueryRow[];
  meta: {
    total_count: number;
    has_more: boolean;
    'x-blood-candidates'?: {
      mode: 'build' | 'reuse' | 'path' | 'none' | 'window' | 'scan';
      field?: string;
      indexed: boolean;
      evaluated: number;
    };
    'x-blood-index'?: {
      mode: 'build' | 'reuse' | 'refresh' | 'refill' | 'scan';
      evaluated: number;
      prefix: number;
    };
    groups?: { values: Fields; count: number; summaries: Fields }[];
  };
  diagnostics: Diagnostic[];
  body_returned: boolean;
}
export interface View { index: number; type: string; name?: string }
export interface Base {
  path: string;
  revision: string;
  views: View[];
  implementations: {type: string; version: string}[];
  projection?: Fields;
}
export interface BaseList { valid: true; bases: Base[]; diagnostics: Diagnostic[] }
export interface BaseWindow { offset: number; limit: number }
export interface BaseGroupPlacement { ordinal: number; total_rows: number; row_ordinals: number[] }
export interface BaseWindowInfo { request: BaseWindow; total_rows: number; groups: BaseGroupPlacement[] }
export interface BaseRowProperties { types: string[]; properties: Fields }
export interface BaseOptions extends Conditional {
  /** Ask the session which path a paged lookup took. */
  'x-blood-index'?: boolean;
  /** Use a conservative raw filter and a bounded projection if available. */
  candidate_scan?: boolean;
  /** Include per-call raw probe, exclusion and narrow binding counts. */
  'x-blood-scan'?: boolean;
  window?: BaseWindow;
  row_properties?: readonly string[];
  max_allocation?: number;
  max_steps?: number;
  cancelled?: boolean;
  index?: number;
  property_types?: Record<string, string>;
  /** Optional per-source facts. A tag capture requires the revision of the complete note and exact, # prefixed tags. */
  observations?: Record<string, Fields & {tag_capture?: {revision: string; tags: string[]}}>;
  /** Return typed groups in first encounter order, bypassing key collation. Defaults to the order in the view. */
  group_order?: 'view' | 'first_seen';
  /** All record paths in captured order, used to break equal sort keys. */
  inventory_order?: readonly string[];
  clock?: string;
  timezone?: string;
  now_ms?: number;
}
export type BaseCandidate =
  | { kind:'unknown' }
  | { kind:'constant'; value:boolean }
  | { kind:'has_tag'; tag:string }
  | { kind:'empty'; field:string; date_typed:boolean }
  | { kind:'text_equal'; field:string; text:string }
  | { kind:'date_day'; field:string; op:'=='|'<'|'<='|'>'|'>='; day:string }
  | { kind:'not'; term:BaseCandidate }
  | { kind:'and'|'or'; left:BaseCandidate; right:BaseCandidate };
export type BaseProjection = { fields:string[]; tags:boolean } | { refusal:string; detail:string };
export interface BasePlanOptions extends BaseOptions {
  /** Include every row that could match or fail. Requires full residual evaluation. */
  candidate_paths?: boolean;
}
export interface BaseExplanation extends Pick<BaseResult,'valid'|'path'|'view'|'columns'|'timezone'|'now_ms'|'revision'> {
  candidate: BaseCandidate;
  projection: BaseProjection;
  semantic: BaseProjection;
  sort_directions: ('ASC'|'DESC')[];
  group_direction: 'ASC'|'DESC'|null;
  limit: number|bigint|null;
  has_summaries: boolean;
  unavailable: { index:number; detail:string }[];
  counts: {included:number; unknown:number; excluded:number};
  candidate_paths?: string[];
}
export type Cell = { value: Value } | { unavailable: string };
export interface BaseResult {
  'x-blood-index'?: 'build' | 'reuse' | 'refresh';
  'x-blood-scan'?: { tested: number; skipped: number; projected: number };
  valid: true;
  window?: BaseWindowInfo;
  row_properties?: BaseRowProperties[];
  path: string;
  revision: string;
  view: View;
  columns: { namespace: string; key: string }[];
  rows: { path: string; revision: string; cells: Cell[] }[];
  groups: { key: Value; rows: number[] }[];
  summaries: Fields;
  matched: number;
  timezone: string;
  now_ms: number;
}

/** Open envelope for additional replay primitives and collection operations. */
export type Operation = { op: string; [option: string]: unknown };
export type Operations = Operation | readonly Operation[];
export interface Result {
  valid?: boolean;
  error?: Diagnostic;
  diagnostics?: Diagnostic[];
  [key: string]: unknown;
}
export interface ResultsByOp {
  read: Note;
  validate: Note;
  validate_all: Catalog;
  describe: Catalog;
  catalog: CatalogInfo;
  new_type_file: NewTypeFile;
  create_type: CreatedType;
  get_type: {valid: true; type: Fields};
  create: Written;
  update: Written;
  merge_records: MergeResult;
  merge_strategies: MergeStrategies;
  record_merge_strategies: MergeStrategies;
  preview_merge: MergePreview;
  save: Written;
  rename: Written;
  delete: Deleted;
  query: QueryResult;
  query_page: QueryPage;
  explain_query: QueryExplanation;
  query_profile: QueryProfile;
  index_keys: IndexKeys;
  index_manifest: IndexManifest;
  index_rows: IndexRows;
  query_candidates: {valid:true; paths:string[]; exact:boolean};
  list_resources: ResourceList;
  read_resource: Resource;
  resource_put: ResourceResult;
  resource_delete: ResourceResult;
  resource_batch: ResourceResult;
  get_contract: ContractRecord;
  map_contract_write: ContractWritePlan;
  create_contract_record: WrittenContract;
  update_contract_record: WrittenContract;
  assess_collection_setup: SetupAssessment;
  assess_collection_resources: DefinitionAssessment;
  apply_collection_setup: SetupAssessment;
  assess_type_pack: PackAssessment;
  apply_type_pack: PackApplication;
  type_pack_bundle: TypePack & { valid: true };
  type_pack_sources: { valid: true; sources: string[] };
  list_bases: BaseList;
  execute_base: BaseResult;
}
export type ResultFor<O extends Operation> = O['op'] extends keyof ResultsByOp ? ResultsByOp[O['op']] : Result;
type Results<O extends Operations> = O extends Operation ? [ResultFor<O>] :
  { -readonly [K in keyof O]: O[K] extends Operation ? ResultFor<O[K]> : never };
export type Plan<O extends Operations = Operations> = {
  catalog: Catalog;
  changes: Changes;
} & ({ valid: true; results: Results<O> } | { valid: false; results: Result[] });
export type Rejection = {
  valid: false;
  error: Diagnostic;
  catalog?: Catalog;
  version: Version;
  results?: never;
  changes?: never;
};
export type SessionPlan<O extends Operations = Operations> =
  (Plan<O> & { version: Version; error?: never }) | Rejection;
export type SyncResult = { valid: true; version: Version; catalog: Catalog } | Rejection;
export type WatchEvent = { id: string; observed_at: string; path: string } & (
  | { kind: 'record_created'; frontmatter: Fields }
  | { kind: 'record_modified'; frontmatter: Fields; changed_fields: string[] }
  | { kind: 'record_renamed'; previous_path: string; frontmatter: Fields }
  | { kind: 'record_deleted' | 'config_changed' | 'type_changed' | 'contract_changed' | 'schema_changed' | 'lock_changed' }
);
export interface ObservationOptions extends CheckVersion {
  mtimes?: ModificationTimes;
  previousIds?: Record<string, string>;
  fileIds?: Record<string, string>;
}
export type Observation = { valid: true; version: Version; catalog: Catalog; events: WatchEvent[] } | Rejection;
export interface MigrationConfirmation {
  assessment_digest: string;
  backup_path: string;
  backup_revision: string;
  source_revision: string;
  target_revision: string;
  catalog_revision: string;
}
export interface MigrationReport {
  source_version: string;
  target_version: string;
  operations: {path:string; action:'create'|'delete'|'replace'; before:string|null; after:string|null}[];
  post_apply_validation: 'pending'|'passed'|'restored';
  records_checked?: number;
  incompatible_records?: {path:string; issues:Diagnostic[]}[];
  record_warnings?: {path:string; issues:Diagnostic[]}[];
  record_extensions?: string[];
  reuse_backup?: boolean;
  retained_backup?: boolean;
  assessment_digest?: string;
  unsupported?: {field:string;message:string;path:string}[];
  diagnostics?: Diagnostic[];
  types?: Fields[];
  warnings?: Diagnostic[];
  backup_path?: string;
  backup_revision?: string;
}
export type MigrationMode = 'analyze'|'apply'|'restore';
export type MigrationReview = {valid:true;mode:'analyze';confirmation:MigrationConfirmation};
export type MigrationOptions =
  | {mode?:'analyze';task_contract?:string;replace_random?:'uuid'|'ulid';review?:never}
  | {mode:'apply';review:MigrationReview;task_contract?:string;replace_random?:'uuid'|'ulid'}
  | {mode:'restore';review:MigrationReview;task_contract?:never;replace_random?:never};
export type MigrationPlan = {changes:Changes;applied:string[]} & (
  | {valid:false;error:Diagnostic;report?:MigrationReport;diff?:string}
  | {valid:true;report:MigrationReport;diff:string;confirmation:MigrationConfirmation} &
      ({mode:'analyze'}|{mode:'apply'|'restore';expected_revision:string})
);
export function migrationPlan(engine:Engine, files:Files, options?:MigrationOptions):MigrationPlan;
export interface Engine {
  (operation: Operation): Result;
  batch(operations: readonly Operation[]): Result[];
  replay: Replay;
}

export function loadReplay(bytes: Source): Promise<Replay>;
export function createEngine(replay: Replay): Engine;
export function wasmEngine(bytes: Source): Promise<Engine>;
export function parse(text: string): Value;
export function stringify(input: unknown, space?: string | number): string | undefined;
export function plan<const O extends Operations>(engine: Engine, files: Files, operations: O, options?: Options): Plan<O>;
export function nextFiles(files: Files, reply: Pick<Plan, 'valid' | 'changes'>): Files;

export class Collection {
  constructor(engine: Engine, files?: Files, options?: Options);
  snapshot(): Files;
  snapshotWithTimes(): TimedSnapshot;
  plan<const O extends Operations>(operations: O): Plan<O>;
  run<const O extends Operations>(operations: O): Plan<O>;
  execute<const O extends Operation>(operation: O): ResultFor<O>;
  read(path: string): Note;
  getContract(path: string, selection: ContractSelection): ContractRecord;
  mapContractWrite(selection: ContractSelection, fields: Fields, options?: ContractMappingOptions): ContractWritePlan;
  createContractRecord(path: string | undefined, selection: ContractSelection, fields: Fields, options?: ContractCreateOptions): WrittenContract;
  updateContractRecord(path: string, selection: ContractSelection, fields: Fields, options?: ContractUpdateOptions): WrittenContract;
  explain(query?: Query): QueryExplanation;
  profile(query?: Query): QueryProfile;
  indexKeys(entries:readonly IndexEntry[],maxBytes?:number): IndexKeys;
  indexManifest(options?: IndexOptions): IndexManifest;
  indexRows(options?: IndexRowsOptions): IndexRows;
  query(query?: Query): QueryResult;
  page(query?:Query, after?:QueryCursor): QueryPage;
  pages(query?:Query): AsyncGenerator<QueryPage>;
  assessSetup(declaration: SetupSource, options?: SetupOptions): SetupAssessment;
  assessDefinitions(declaration: SetupSource, options?: Pick<SetupOptions,'adopt'>): DefinitionAssessment;
  applySetup(declaration: SetupSource, review: SetupAssessment, options?: ApplySetupOptions): SetupAssessment;
  assessTypePack(bundle: TypePack, options?: PackOptions): PackAssessment;
  applyTypePack(bundle: TypePack, assessmentDigest: string, options?: PackOptions & ResourceOptions): PackApplication;
  inspectCatalog(): CatalogInfo;
  newTypeFile(doc: string): NewTypeFile;
  createType(doc: string, options?: ResourceOptions): CreatedType;
  listResources(): ResourceList;
  readResource(path: string): Resource;
  putResource(path: string, doc: string, options?: ResourcePutOptions): ResourceResult;
  deleteResource(path: string, options?: ResourceDeleteOptions): ResourceResult;
  editResources(operations: readonly ResourceEdit[], options?: ResourceOptions): ResourceResult;
  listBases(options?: Fields): BaseList;
  executeBase(path: string, options?: BaseOptions): BaseResult;
  explainBase(path: string, options?: BasePlanOptions): BaseExplanation;
  create(path: string, frontmatter: Fields, body?: string): Written;
  update(path: string, patch: Fields, options?: UpdateOptions): Written;
  mergeStrategies(path: string, fields?: readonly string[]): MergeStrategies;
  previewMerge(path: string, base: EditorBase, document: string, options?: MergeOptions): MergePreview;
  save(path: string, base: EditorBase, document: string, options?: SaveOptions): Written;
  rename(from: string, to: string, options?: MoveOptions): Written;
  delete(path: string, options?: MoveOptions): Deleted;
}

export interface Session {
  readonly version: Version;
  readonly catalog: Catalog;
  snapshot(): Promise<Files>;
  snapshotWithTimes(): Promise<TimedSnapshot>;
  sync(changes: Changes, options?: CheckVersion & {mtimes?: ModificationTimes}): Promise<SyncResult>;
  observe(changes: Changes, options?: ObservationOptions): Promise<Observation>;
  plan<const O extends Operations>(operations: O, options?: CheckVersion): Promise<SessionPlan<O>>;
  run<const O extends Operations>(operations: O, options?: CheckVersion): Promise<SessionPlan<O>>;
  execute<const O extends Operation>(operation: O, options?: CheckVersion): Promise<ResultFor<O>>;
  read(path: string): Promise<Note>;
  getContract(path: string, selection: ContractSelection): Promise<ContractRecord>;
  mapContractWrite(selection: ContractSelection, fields: Fields, options?: ContractMappingOptions): Promise<ContractWritePlan>;
  createContractRecord(path: string | undefined, selection: ContractSelection, fields: Fields, options?: ContractCreateOptions): Promise<WrittenContract>;
  updateContractRecord(path: string, selection: ContractSelection, fields: Fields, options?: ContractUpdateOptions): Promise<WrittenContract>;
  explain(query?: Query): Promise<QueryExplanation>;
  profile(query?: Query): Promise<QueryProfile>;
  indexKeys(entries:readonly IndexEntry[],maxBytes?:number): Promise<IndexKeys>;
  indexManifest(options?: IndexOptions): Promise<IndexManifest>;
  indexRows(options?: IndexRowsOptions): Promise<IndexRows>;
  query(query?: Query): Promise<QueryResult>;
  page(query?:Query, after?:QueryCursor): Promise<QueryPage>;
  pages(query?:Query): AsyncGenerator<QueryPage>;
  assessSetup(declaration: SetupSource, options?: SetupOptions): Promise<SetupAssessment>;
  assessDefinitions(declaration: SetupSource, options?: Pick<SetupOptions,'adopt'>): Promise<DefinitionAssessment>;
  applySetup(declaration: SetupSource, review: SetupAssessment, options?: ApplySetupOptions): Promise<SetupAssessment>;
  assessTypePack(bundle: TypePack, options?: PackOptions): Promise<PackAssessment>;
  applyTypePack(bundle: TypePack, assessmentDigest: string, options?: PackOptions & ResourceOptions): Promise<PackApplication>;
  inspectCatalog(): Promise<CatalogInfo>;
  newTypeFile(doc: string): Promise<NewTypeFile>;
  createType(doc: string, options?: ResourceOptions): Promise<CreatedType>;
  listResources(): Promise<ResourceList>;
  readResource(path: string): Promise<Resource>;
  putResource(path: string, doc: string, options?: ResourcePutOptions): Promise<ResourceResult>;
  deleteResource(path: string, options?: ResourceDeleteOptions): Promise<ResourceResult>;
  editResources(operations: readonly ResourceEdit[], options?: ResourceOptions): Promise<ResourceResult>;
  listBases(options?: Fields): Promise<BaseList>;
  executeBase(path: string, options?: BaseOptions): Promise<BaseResult>;
  explainBase(path: string, options?: BasePlanOptions): Promise<BaseExplanation>;
  create(path: string, frontmatter: Fields, body?: string): Promise<Written>;
  update(path: string, patch: Fields, options?: UpdateOptions): Promise<Written>;
  mergeStrategies(path: string, fields?: readonly string[]): Promise<MergeStrategies>;
  previewMerge(path: string, base: EditorBase, document: string, options?: MergeOptions): Promise<MergePreview>;
  save(path: string, base: EditorBase, document: string, options?: SaveOptions): Promise<Written>;
  rename(from: string, to: string, options?: MoveOptions): Promise<Written>;
  delete(path: string, options?: MoveOptions): Promise<Deleted>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export type SessionFactory = (files?: Files, options?: Options) => Promise<Session>;
export function wasmSessions(bytes: Source): Promise<SessionFactory>;
export function openWasmSession(bytes: Source, files?: Files, options?: Options): Promise<Session>;

export interface ObservedRecord extends EditorBase { id: string; mtime?: number | bigint }
export type MediaClass = 'image' | 'audio' | 'video' | 'pdf' | 'other';
export interface FileInclusion {
  include: MediaClass[];
  exclude: string[];
  max_size?: number | bigint | null;
}
export interface BlobDescriptor {
  kind:'blob';
  revision:string;
  size:number | bigint;
  blob_id:string;
  id_epoch:number | bigint;
  part_size:number | bigint;
}
export interface AttachmentDescriptor {
  kind:'attachment_v1';
  revision:string;
  size:number | bigint;
  collection:string;
  key_epoch:number | bigint;
  attachment_id:string;
  manifest_hash:string;
}
export type FileDescriptor = BlobDescriptor | AttachmentDescriptor;
export interface FileHolder {
  path:string;
  kind:'ordinary' | 'unindexed_markdown';
  content:FileDescriptor;
}
export interface ObservedFile extends FileHolder { id:string }
export interface HistoryState {
  /** Supply an empty map to start tracking modification clocks at the next write. */
  mtimes?: ModificationTimes;
  /** Exact prior Markdown bodies keyed by sha256: of the body bytes alone. */
  retained_bodies?: Record<string,string>;
  /** Opt in to bounded, ordered retention of superseded Markdown bodies. */
  body_cache?: {max_entries:number;max_bytes:number;oldest_first?:{revision:string;text:string}[]};
  pinned_roles?: true;
  objects?: Record<string,FileHolder>;
  file_tombstones?: Record<string,FileHolder>;
  inclusion?: FileInclusion;
  files: Files;
  ids: Record<string,string>;
  aliases: Record<string,string>;
  tombstones: Record<string,EditorBase>;
}
export type HistorySeed = Pick<HistoryState,'files'> & Partial<Omit<HistoryState,'files'>>;
export type DocumentObservation = Conditional & {op?: 'document'; id: string} & (
  {base?: EditorBase | null; new: EditorBase} | {base: EditorBase; new: null}
);
export type FileObservation =
  | {op:'file_put'; id:string; path:string; content:BlobDescriptor; base?:string | null; if_revision?:string | null}
  | {op:'file_attach'; id:string; path:string; content:AttachmentDescriptor; mtime?:number|bigint|null; base?:string | null; if_revision?:string | null}
  | {op:'file_move'; id:string; from:string; to:string; if_revision?:string | null; update_refs?:boolean}
  | {op:'file_delete'; id:string; base?:string | null; if_revision?:string | null}
  | {op:'ordinary_attachment_continuation'; id:string; path:string; prior:FileDescriptor; content:AttachmentDescriptor}
  | {op:'unindexed_markdown_put'; id:string; path:string; content:FileDescriptor; expected?:FileDescriptor | null}
  | {op:'record_to_unindexed_markdown'; id:string; path:string; content:FileDescriptor; prior_revision:string}
  | {op:'ordinary_file_to_record' | 'unindexed_markdown_to_record'; id:string; path:string; document:string; prior:FileDescriptor};
export type PlanCreate = {op:'create'; id:string; path?:string; type?:string} & (
  {frontmatter?:Fields; body?:string; document?:never} | {document:string; frontmatter?:never; body?:never}
);
export interface PlanUpdate extends Conditional {
  op:'update';
  id:string;
  patch?:Fields;
  unset?: readonly string[];
  add?: Record<string,readonly Value[]>;
  remove?: Record<string,readonly Value[]>;
  base?: readonly {key:string; observed?:Value}[];
  body?:string;
  body_base?:string;
  body_base_text?:string;
  body_edits?: readonly {start:number; end:number; insert:string}[];
  require_live?:boolean;
  update_refs?:boolean;
}
export type PlanRecord = PlanCreate | PlanUpdate
  | (Conditional & {op:'rename'; id:string; from:string; to:string; update_refs?:boolean})
  | (Conditional & {op:'delete'; id:string; base_revision?:string});
export type PlanResource =
  | {op:'resource_put'; path:string; document:string; base_revision?:string; must_not_exist?:boolean}
  | {op:'resource_delete'; path:string; base_revision?:string};
export type HistoryOperation = DocumentObservation | PlanRecord | FileObservation | PlanResource
  | {op:'sync_settings'; settings:FileInclusion}
  | {op:'conflict_dismiss'; id:string; mutation:string};
export interface HistoryOptions {
  source?:'api' | 'external';
  stage?:'submit' | 'head' | 'resurrect';
  validation?:'off' | 'warn' | 'error';
  details?:boolean;
  conflict_mode?:'record' | 'reject';
  clock_ms?:number | bigint;
  seed?:string;
  timezone?:string;
  local_date?:string;
}
export interface HistoryMutation extends HistoryOptions { ops: readonly HistoryOperation[] }
export type FileEffect =
  | {kind:'put_file'; id:string; path:string; content:BlobDescriptor}
  | {kind:'put_attachment_file'; id:string; path:string; content:AttachmentDescriptor; mtime:number|bigint|null}
  | {kind:'put_unindexed_markdown'; id:string; path:string; content:FileDescriptor}
  | {kind:'remove_file'; id:string; path:string}
  | {kind:'reindex_ordinary_file' | 'reindex_unindexed_markdown'; id:string; path:string; document:string}
  | {kind:'put_settings'; settings:FileInclusion};
export type RecordEffect = {kind:'put_record'; id:string; path:string; document:string}
  | {kind:'remove_record'; id:string; path:string};
export type ConflictSide = {value:Value} | {text:string} | {missing:true} | {deleted:true}
  | {file:FileDescriptor} | {unindexed_markdown:FileDescriptor};
export interface RecordConflict {
  id: string;
  field: string | null;
  kind: 'field' | 'body' | 'frontmatter' | 'path' | 'delete' | 'file';
  base: ConflictSide | null;
  kept: ConflictSide;
  lost: ConflictSide;
}
export interface PlanDetails {
  touches: string[];
  ends_batch: boolean;
  issues: {id:string|null;code:string}[];
  base_text_fills: {op_index:number;text:string}[];
  link_rewrites: {op_index:number;id:string;path:string;field:string|null;old_value:string;new_value:string}[];
  broken_links: {op_index:number;target:string;id:string;path:string;field:string|null;value:string}[];
}
export type ResourceEffect = {kind:'put_resource'; path:string; document:string}
  | {kind:'remove_resource'; path:string};
export interface HistoryReceipt {
  details?: PlanDetails;
  status: 'applied' | 'merged' | 'conflicted';
  effects: (RecordEffect | FileEffect | ResourceEffect)[];
  notes?: {id:string|null;code:string}[];
  aliases: {path:string;id:string}[];
  conflicts: RecordConflict[];
}
export interface HistoryArchive {
  format: 'mdbase-blood/record-history/1';
  initial: HistoryState;
  mutations: HistoryMutation[];
  entries: HistoryReceipt[];
}
export interface RecordHostOptions {
  /** The trusted host chooses the policy for new writes. Defaults to synced. */
  admission?:'synced'|'local';
}
export type SourceFootprint =
  | {valid:true; bytes:number; depth:number; values:number; estimated_heap_bytes:number}
  | {valid:false; error:{code:'too_large'; details:{
      reason:'record_too_large'|'record_frontmatter_limit_exceeded'; path:string;
      limit:'source_bytes'|'StringBytes'|'Depth'|'Values'|'EstimatedHeapBytes'; actual:number; max:number
  }}};
export type SubmitOptions = Omit<HistoryOptions,'source'|'stage'> & {ifVersion?:number};
export type HistoryEdits = HistoryOperation | readonly HistoryOperation[];
export interface HistorySession extends Pick<Session,'version'|'read'|'query'|'page'|'pages'|'explain'|'profile'|'indexKeys'|'indexRows'|'indexManifest'|'executeBase'|'explainBase'|'plan'|'close'|typeof Symbol.asyncDispose> {
  checkpoint(options?: CheckVersion): Promise<HistoryState>;
  holder(id: string): Promise<ObservedRecord|ObservedFile|undefined>;
  deleted(id: string): Promise<ObservedRecord|ObservedFile|undefined>;
  lookup(path: string): Promise<ObservedRecord|ObservedFile|undefined>;
  preview(ops: HistoryEdits, options?: HistoryOptions & CheckVersion): Promise<HistoryReceipt>;
  append(ops: HistoryEdits, options?: HistoryOptions & CheckVersion): Promise<HistoryReceipt>;
  submit(ops: HistoryEdits, options?: SubmitOptions): Promise<HistoryReceipt>;
  capture(ops: HistoryEdits, options?: SubmitOptions): Promise<HistoryReceipt>;
  extend(mutations: readonly HistoryMutation[], options?: CheckVersion): Promise<HistoryReceipt[]>;
}
export type HistoryFactory = (state?: HistorySeed, options?: Options & RecordHostOptions) => Promise<HistorySession>;
export function wasmHistories(bytes: Source): Promise<HistoryFactory>;
export function openWasmHistory(bytes: Source, state?: HistorySeed, options?: Options & RecordHostOptions): Promise<HistorySession>;
export class RecordHistory {
  constructor(engine: Engine, state?: HistorySeed, options?: RecordHostOptions);
  checkSource(path: string, document: string): SourceFootprint;
  submit(ops: HistoryEdits, options?: SubmitOptions): HistoryReceipt;
  capture(ops: HistoryEdits, options?: SubmitOptions): HistoryReceipt;
  get version(): number;
  checkpoint(): HistoryState;
  collection(options?: Options): Collection;
  current(id: string): ObservedRecord | undefined;
  deleted(id: string): ObservedRecord | undefined;
  lookup(path: string): ObservedRecord | undefined;
  file(id: string): ObservedFile | undefined;
  fileAt(path: string): ObservedFile | undefined;
  deletedFile(id: string): ObservedFile | undefined;
  preview(ops: HistoryEdits, options?: HistoryOptions & {ifVersion?:number}): HistoryReceipt;
  append(ops: HistoryEdits, options?: HistoryOptions & {ifVersion?:number}): HistoryReceipt;
  extend(mutations: readonly HistoryMutation[], options?: {ifVersion?: number}): HistoryReceipt[];
  archive(): HistoryArchive;
  serialize(): string;
  static replay(engine: Engine, source: string | HistoryArchive, options?: RecordHostOptions): RecordHistory;
}
