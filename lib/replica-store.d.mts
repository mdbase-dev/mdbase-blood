import type {Engine} from './index.mjs';
import type {Replica,ReplicaLog,LogOptions,ReplicaOptions,Head,View} from './replica.mjs';

interface Durable {
  /** Increases for every committed state change including local submissions. */
  readonly generation:number;
  close():void;
  [Symbol.dispose]():void;
}

/** A separate immutable SQLite attachment database. */
export class SQLiteFileStore {
  constructor(filename:string|URL,options?:{readOnly?:boolean;existing?:boolean});
  readonly empty:boolean;
  has(revision:string):boolean;
  get(revision:string):Uint8Array|undefined;
  put(revision:string,bytes:Uint8Array):void;
  close():void;
  [Symbol.dispose]():void;
}

export interface StoredReplica extends Replica,Durable {}
export class StoredReplica {
  /** Require a pre-existing database for this device and collection. */
  static open(engine:Engine,path:string|URL,options:ReplicaOptions):StoredReplica;
  /** Called before a changed page commits. Throw to abort. May run again after a race. */
  receiveChecked(packet:Parameters<Replica['receive']>[0],validate:(view:View)=>undefined):ReturnType<Replica['receive']>;
  constructor(engine:Engine,path:string|URL,options:ReplicaOptions);
}

export interface StoredReplicaLog extends ReplicaLog,Durable {}
export class StoredReplicaLog {
  /** Open a verified existing log. Never seed a new log at a missing path. */
  static open(engine:Engine,path:string|URL):StoredReplicaLog;
  /** Import one checked extension in a single transaction. */
  extend(archive:string):{added:number;head:Head};
  constructor(engine:Engine,path:string|URL,options:LogOptions);
}
