import type {Engine} from './index.mjs';
import type {Replica,ReplicaLog,LogOptions,ReplicaOptions} from './replica.mjs';

interface Durable {
  /** Increases for every committed state change including local submissions. */
  readonly generation:number;
  close():void;
  [Symbol.dispose]():void;
}

export interface StoredReplica extends Replica,Durable {}
export class StoredReplica {
  constructor(engine:Engine,path:string|URL,options:ReplicaOptions);
}

export interface StoredReplicaLog extends ReplicaLog,Durable {}
export class StoredReplicaLog {
  constructor(engine:Engine,path:string|URL,options:LogOptions);
}
