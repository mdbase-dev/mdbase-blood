/** A single fully hosted folder. Writers commit immediately. */
export type ErrorCode = 'invalid_input' | 'invalid_query' | 'not_a_collection' | 'already_hosted' |
  'not_found' | 'conflict' | 'invalid_record' | 'invalid_request' | 'closed' | 'io' | 'store' | (string & {});
export class MdbaseError extends Error {
  readonly code: ErrorCode;
  readonly help: string;
  readonly location?: string|null;
  readonly details?: unknown;
  constructor(code: ErrorCode,message: string,help?: string,extra?: {location?:string|null;details?:unknown});
}
export interface Issue {
  code:string;
  severity:'error'|'warning';
  message:string;
  location:string|null;
  type:string|null;
  details:unknown;
}
export interface Fields { [key:string]:unknown }
export interface Record {
  id:string;
  path:string;
  revision:string;
  frontmatter:Fields;
  effective:Fields|null;
  body:string|null;
  document:string|null;
  types:string[];
  issues:Issue[];
}
export type Target=string|{id:string}|{path:string}|Record;
export interface Query {
  types?:string[];
  where?:string;
  order_by?:{field:string;direction:'asc'|'desc'}[];
  limit?:number;
  offset?:number;
  include_body?:boolean;
  timezone?:string;
  projections?:unknown;
  select?:string[];
  [member:string]:unknown;
}
export interface Page { records:Record[]; complete:boolean; issues:Issue[] }
export interface CreateInput {
  path?:string;
  type?:string;
  frontmatter?:Fields;
  body?:string;
  document?:string;
}
export interface Guard { ifRevision?:string }
export interface UpdateInput extends Guard {
  set?:Fields;
  unset?:string[];
  add?:{[key:string]:unknown[]};
  remove?:{[key:string]:unknown[]};
  body?:string;
}
export interface RenameOptions extends Guard { updateRefs?:boolean }
export type Op =
  | ({op:'create'} & CreateInput)
  | ({op:'update';target:Target} & UpdateInput)
  | ({op:'replace';target:Target;document:string} & Guard)
  | ({op:'rename';target:Target;to:string} & RenameOptions)
  | ({op:'delete';target:Target} & Guard);
export interface Change { id:string; path:string; kind:'put'|'remove' }
export interface Changes { changes:Change[]; cursor:string; reset:boolean }
export interface Hold { id:string; path:string; reason:string; since:number }
export type HoldResolution =
  | {how:'keep_mine'|'take_theirs'|'delete'|'keep_both'}
  | {how:'use';text:string};
export interface Status { pending:number; holds:number; unresolved:number }
export interface Links { outgoing:{target:string;resolved:string|null}[]; backlinks:string[] }
export interface Catalog {
  valid:boolean;
  spec_version:string|null;
  types:{name:string;path:string;version:number|null}[];
  contracts:{id:string;version:string;contract_type:string;digest:string;path:string}[];
  issues:Pick<Issue,'code'|'message'|'location'|'type'>[];
}
export interface InitOptions { name?:string; timezone?:string }
export interface OpenOptions {
  /** standalone runs the entire folder host inside mdbase-local (make native-library). */
  backend?:'native'|'wasm'|'standalone';
  /** Standalone host on Linux. Inherits BLOOD_THREADS when omitted. */
  threads?:1|2|4;
  /** Defaults to a private .mdbase/blood directory under the root. */
  stateDir?:string;
  timezone?:string;
  /** Use lower limits on the snapshot size. */
  constrained?:boolean;
  /** Defaults to full folder verification. For existing records, 'events' adds
   * Linux change notifications to target and resource checks. Notifications can
   * miss writes through shared mappings, other mounts or external hard links.
   * 'targets' relies on your last scan for other records. Structural writes
   * and disputed views require a full check under all three policies. */
  writeCheck?:'folder'|'events'|'targets';
  /** Persist the SQLite mode. Use WAL only on a local filesystem on a single machine. */
  stateJournal?:'wal'|'delete';
  /** Opt into a SQLite commit decision for single same-path edits. */
  commitMode?:'journal'|'sqlite';
  /** Override a leftover host descriptor. Cannot override an OS lock. */
  takeOver?:boolean;
  client?:[name:string,version:string];
}
export class Collection {
  private constructor();
  readonly root:string;
  static open(root:string,options?:OpenOptions):Promise<Collection>;
  static init(root:string,init?:InitOptions,options?:OpenOptions):Promise<Collection>;
  get(target:Target):Promise<Record|null>;
  document(target:Target):Promise<string|null>;
  query(query?:Query):Promise<Page>;
  create(input:CreateInput):Promise<Record>;
  update(target:Target,input:UpdateInput):Promise<Record>;
  replace(target:Target,document:string,options?:Guard):Promise<Record>;
  rename(target:Target,to:string,options?:RenameOptions):Promise<Record>;
  delete(target:Target,options?:Guard):Promise<void>;
  batch(ops:Op[]):Promise<Record[]>;
  validate():Promise<{path:string;issues:Issue[]}[]>;
  validateOne(target:Target):Promise<Issue[]>;
  types():Promise<string[]>;
  catalog():Promise<Catalog>;
  links(target:Target):Promise<Links>;
  changes(cursor?:string):Promise<Changes>;
  holds():Promise<Hold[]>;
  resolveHold(id:string,resolution:HoldResolution):Promise<void>;
  scanReport():Promise<{accepted:boolean;skipped?:{path:string;reason:string}[];diagnostics:Issue[];rejected:{path:string;issues:Issue[]}[]}>;
  status():Promise<Status>;
  rescan():Promise<void>;
  settle(maxWaitMs?:number):Promise<boolean>;
  close():Promise<void>;
  [Symbol.asyncDispose]():Promise<void>;
}
