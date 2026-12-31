import type {Collection,DocumentObservation,Engine,HistoryState,PlanRecord} from './index.mjs';
import type {CaptureOptions,Head,Receipt,Witness,ReplicaOptions,Request,SyncOptions,SyncResult,Transport,View} from './replica.mjs';

export interface HeldEdit extends Receipt {request:Request}
export interface FolderHold {
  id:string;record:string;revision:string;path:string;since:number;saves:number;
  reason:'conflict'|'deleted_elsewhere'|'not_logged';mine:string;theirs?:string;base?:string;
  removed?:boolean;theirs_path?:string;
}
export interface HeldAttachmentVersion {revision:string;size:number}
export interface RepairCounts {count:number;bytes:number}
export interface RepairReport {
  valid:boolean;applied:boolean;complete:boolean;
  collection:string;head:Head;device_head:Head;
  required:RepairCounts;present:RepairCounts;restored:RepairCounts;
  recoverable:HeldAttachmentVersion[];unavailable:HeldAttachmentVersion[];
}
export interface FolderFileHold {
  id:string;file:string;revision:string;path:string;since:number;saves:number;
  reason:'conflict'|'deleted_elsewhere'|'not_logged';base_revision?:string;theirs_path?:string;
  mine?:HeldAttachmentVersion;theirs?:HeldAttachmentVersion;
  moved?:boolean;removed?:boolean;
}
export type FolderChoice=Pick<FolderHold,'id'|'revision'>&(
  {how:'keep_mine'|'take_theirs'|'keep_both'|'delete'}|{how:'use';text:string});
/** Immutable plaintext bytes keyed by their sha256 revision, such as SQLiteFileStore. */
export interface SharedFileStore {
  has(revision:string):boolean|Promise<boolean>;
  get(revision:string):Uint8Array|undefined|Promise<Uint8Array|undefined>;
  put(revision:string,bytes:Uint8Array):void|Promise<void>;
}
export interface FolderOptions extends ReplicaOptions {
  /** Track ordinary files such as images too. Fixed when the checkout is created. */
  attachments?:boolean;
}
export interface FolderSyncOptions extends SyncOptions {
  /** Required for every sync of a checkout created with attachments. */
  sharedFiles?:SharedFileStore;
}
export interface FolderView extends View {
  /** Present only for a checkout created with attachments. */
  attachments?:true;
  /** Attachment paths whose bytes have not arrived. The folder keeps its previous snapshot until a sync fetches them. */
  missing?:string[];
  missing_files?:Array<{path:string;revision:string;size:number}>;
  held:HeldEdit[];
  /** The captured Markdown copies kept for review, keyed by affected path. */
  record_holds?:FolderHold[];
  /** Rejected attachment edits, when the engine can review them. */
  file_holds?:FolderFileHold[];
  /** Every retained edit has an associated choice and no edit is deferred. */
  reviewable?:boolean;
  dirty:string[];
}
export interface FolderResult extends SyncResult {
  held:HeldEdit[];
  written:string[];
  /** Bytes copied during this call, for a checkout created with attachments. */
  files?:{published:{count:number;bytes:number};fetched:{count:number;bytes:number}};
}
/** Only for a checkout with attachments. A put must name bytes the folder already holds. */
export type FolderFileEdit = {op:'file_put';id:string;path:string;if_revision?:string;content:Record<string,unknown>} |
  {op:'file_move';id:string;from:string;to:string;if_revision?:string;update_refs?:boolean} |
  {op:'file_delete';id:string;if_revision?:string};
export type FolderEdit = PlanRecord | DocumentObservation | FolderFileEdit | {op:'conflict_dismiss';id:string;mutation:string};

export class ReplicaFolder {
  private constructor();
  static create(engine:Engine,directory:string,options:FolderOptions):ReplicaFolder;
  /** Take a read-only snapshot. Unfinished checkouts require an explicit writable open. */
  /** Verify the shared log and its file store. Only apply writes any bytes.
   * create requires an absent destination. The checkout is always read-only. */
  static repair(engine:Engine,directory:string,options:{
    log:string;sharedFiles:string;create?:boolean;apply?:boolean;
  }):RepairReport;
  static inspect(engine:Engine,directory:string):{collection:string;device:string;view:FolderView;archive:string};
  static open(engine:Engine,directory:string):ReplicaFolder;
  readonly collection:string;
  readonly device:string;
  readonly attachments:boolean;
  readonly initial:HistoryState;
  readonly head:Head;
  readonly pending:number;
  witness(key:string):Witness;
  receipt(key:string):Receipt|undefined;
  view():FolderView;
  /** Return the durable archive. Call capture first to include unobserved files. */
  serialize():string;
  /** Read a captured or fetched version, including one from a rejected edit. */
  attachment(revision:string):Uint8Array|undefined;
  asCollection():Collection;
  capture():Receipt|undefined;
  submit(key:string,edits:FolderEdit|readonly FolderEdit[],options?:CaptureOptions):Receipt;
  /** Copy the attachments of the initial state into a new shared store, before another device joins. */
  publishInitial(sharedFiles:SharedFileStore,options?:{signal?:AbortSignal}):Promise<{count:number;bytes:number}>;
  sync(log:Transport,options?:FolderSyncOptions):Promise<FolderResult>;
  /** Resolve the complete reviewed set. Repeating the same ID and choices returns the current receipt without another write. */
  resolveHolds(id:string,choices:FolderChoice[]):{receipt?:Receipt;written:string[];replayed?:boolean};
  acceptRemote(rejectedIds:string[]):string[];
  close():void;
  [Symbol.dispose]():void;
}
