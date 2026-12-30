import type {Collection,DocumentObservation,Engine,HistoryState,PlanRecord} from './index.mjs';
import type {CaptureOptions,Head,Receipt,Witness,ReplicaOptions,Request,SyncOptions,SyncResult,Transport,View} from './replica.mjs';

export interface HeldEdit extends Receipt {request:Request}
export interface FolderView extends View {
  held:HeldEdit[];
  /** The captured Markdown copies kept for review, keyed by affected path. */
  record_holds?:Array<{id:string;record:string;path:string;since:number;saves:number;
    reason:'conflict'|'deleted_elsewhere';mine:string;theirs?:string;base?:string}>;
  dirty:string[];
}
export interface FolderResult extends SyncResult {
  held:HeldEdit[];
  written:string[];
}
export type FolderEdit = PlanRecord | DocumentObservation | {op:'conflict_dismiss';id:string;mutation:string};

export class ReplicaFolder {
  private constructor();
  static create(engine:Engine,directory:string,options:ReplicaOptions):ReplicaFolder;
  /** Take a read-only snapshot. Unfinished checkouts require an explicit writable open. */
  static inspect(engine:Engine,directory:string):{collection:string;device:string;view:FolderView;archive:string};
  static open(engine:Engine,directory:string):ReplicaFolder;
  readonly collection:string;
  readonly device:string;
  readonly initial:HistoryState;
  readonly head:Head;
  readonly pending:number;
  witness(key:string):Witness;
  receipt(key:string):Receipt|undefined;
  view():FolderView;
  /** Return the durable archive. Call capture first to include unobserved files. */
  serialize():string;
  asCollection():Collection;
  capture():Receipt|undefined;
  submit(key:string,edits:FolderEdit|readonly FolderEdit[],options?:CaptureOptions):Receipt;
  sync(log:Transport,options?:SyncOptions):Promise<FolderResult>;
  acceptRemote(rejectedIds:string[]):string[];
  close():void;
  [Symbol.dispose]():void;
}
