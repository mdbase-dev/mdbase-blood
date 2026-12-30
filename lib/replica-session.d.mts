import type {CheckVersion,HistoryEdits,ObservedFile,ObservedRecord,Options,Session,SessionFactory,Source} from './index.mjs';
import type {Accepted,CaptureOptions,Delivery,Head,LogOptions,Offer,Packet,Page,PageOptions,Receipt,Witness,
  ReplicaOptions,SyncOptions,SyncResult,Transport,View} from './replica.mjs';

type Restore = {archive:string;initial?:never;collection?:never;device?:never};
export type PeerStart = Restore | ReplicaOptions & {archive?:never};
export type LogStart = Restore | LogOptions & {archive?:never;device?:never};
export type Branch = {confirmed?:boolean};
type Holder = ObservedRecord|ObservedFile|undefined;
interface Resident extends Pick<Session,'version'|'plan'|'query'|'page'|'pages'|'executeBase'|'close'|typeof Symbol.asyncDispose> {
  readonly head:Head;
  readonly pending:number;
  readonly collection:string;
  witness(id:string):Promise<Witness>;
  receipt(id:string):Promise<Receipt|undefined>;
  view():Promise<View>;
  record:Session['read'];
  holder(id:string,options?:Branch):Promise<Holder>;
  lookup(path:string,options?:Branch):Promise<Holder>;
  deleted(id:string,options?:Branch):Promise<Holder>;
  serialize(options?:CheckVersion):Promise<string>;
}
export interface LogSession extends Resident, Transport {
  readonly device:undefined;
  read(after:Head,options?:PageOptions):Promise<Page>;
  append(packet:Packet,options?:CheckVersion):Promise<Accepted>;
}
export interface ReplicaSession extends Resident {
  readonly device:string;
  submit(id:string,ops:HistoryEdits,options?:CaptureOptions & CheckVersion):Promise<Receipt>;
  offer(options?:PageOptions & CheckVersion):Promise<Offer>;
  receive(packet:Packet,options?:CheckVersion):Promise<Delivery>;
  sync(log:Transport,options?:SyncOptions):Promise<SyncResult>;
}
export interface ReplicaFactory {
  openReplica(options:PeerStart & Options):Promise<ReplicaSession>;
  openReplicaLog(options:LogStart & Options):Promise<LogSession>;
}
export function replicaFactory(open:SessionFactory):ReplicaFactory;
export function wasmReplicas(bytes:Source):Promise<ReplicaFactory>;
