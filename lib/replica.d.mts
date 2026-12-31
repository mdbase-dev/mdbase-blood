import type {Collection,Engine,HistoryEdits,HistoryMutation,HistoryOptions,HistoryReceipt,HistorySeed,
  HistoryState,RecordConflict} from './index.mjs';

export interface Head {seq:number;hash:string}
export interface LogOptions {collection:string;initial?:HistorySeed}
export interface ReplicaOptions extends LogOptions {device:string}
export type CaptureOptions = Omit<HistoryOptions,'stage'|'details'|'local_date'>;
export interface Request {
  id:string;
  origin:string;
  base:Head;
  mutation:CaptureOptions & Pick<HistoryMutation,'ops'>;
}
export interface Entry {previous:Head;request:Request;result:string;hash:string}
export interface Packet {format:'mdbase-blood/exchange/1';collection:string;base:Head;entries:Entry[]}
export interface ViewHeader {head:Head;pending:number}
export interface PageOptions {limit?:number}
export interface Page extends ViewHeader {packet:Packet}
export interface Receipt {
  mutation:string;
  state:'pending'|'rejected'|'confirmed';
  seq?:number;
  /** Only on the originating device. */
  status?:HistoryReceipt['status'];
  conflicts?:RecordConflict[];
  problem?:{code:string;reason?:string;details?:{path:string}};
}
export interface Witness extends ViewHeader {
  receipt:Receipt;
  /** Metadata at this position. Absent on a rejection or a deferred pending edit. */
  records?:{id:string;path:string;revision:string;types:string[];frontmatter:Record<string,unknown>;
    confirmed_seq:number;mtime?:number}[];
}
export interface OpenConflict {mutation:string;seq:number;conflict:RecordConflict}
export interface View extends ViewHeader {
  confirmed:HistoryState;
  visible:HistoryState;
  latest:Record<string,number>;
  pending_records:Record<string,string>;
  deferred:Receipt[];
  receipts:Record<string,Receipt>;
  /** Rejections of previously accepted requests include the original edit. */
  rejections:Record<string,Receipt & {request?:Request}>;
  conflicts:OpenConflict[];
}
export interface Offer extends Page {rejected:Receipt[]}
export interface Delivery extends ViewHeader {
  status:'applied'|'unchanged';
  receipts:Receipt[];
}
export type Accepted = Delivery | (ViewHeader & {status:'head_moved'});
export interface SyncOptions extends PageOptions {rounds?:number;signal?:AbortSignal}
export interface SyncResult extends ViewHeader {receipts:Receipt[];raced:number;rounds:number}
export interface Transport {
  read(after:Head,options?:PageOptions):Page|Promise<Page>;
  append(packet:Packet):Accepted|Promise<Accepted>;
}
export interface Peer extends ViewHeader {
  receive(packet:Packet):Delivery|Promise<Delivery>;
  offer(options?:PageOptions):Offer|Promise<Offer>;
}
export class ReplicaError extends Error {
  code:string;
  constructor(problem:{code:string;[key:string]:unknown});
}
declare abstract class Endpoint {
  readonly collection:string;
  readonly head:Head;
  readonly pending:number;
  serialize():string;
  view():View;
  witness(id:string):Witness;
  receipt(id:string):Receipt|undefined;
  asCollection():Collection;
}
export class ReplicaLog extends Endpoint implements Transport {
  constructor(engine:Engine,options:LogOptions);
  readonly device:undefined;
  static restore(engine:Engine,text:string):ReplicaLog;
  extensionLength(after:Head):number;
  append(packet:Packet):Accepted;
  read(after:Head,options?:PageOptions):Page;
}
export class Replica extends Endpoint implements Peer {
  constructor(engine:Engine,options:ReplicaOptions);
  readonly device:string;
  static restore(engine:Engine,text:string):Replica;
  submit(id:string,ops:HistoryEdits,options?:CaptureOptions):Receipt;
  offer(options?:PageOptions):Offer;
  receive(packet:Packet):Delivery;
  sync(log:Transport,options?:SyncOptions):Promise<SyncResult>;
}
export function synchronize(peer:Peer,log:Transport,options?:SyncOptions):Promise<SyncResult>;
