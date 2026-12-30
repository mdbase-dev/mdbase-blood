import type {Engine,HistoryFactory,SessionFactory} from './index.mjs';
import type {ReplicaFactory} from './replica-session.mjs';

export interface Embedded extends ReplicaFactory {
  readonly engine:Engine;
  readonly openSession:SessionFactory;
  readonly openHistory:HistoryFactory;
  zipBackup(data:Uint8Array):Uint8Array;
}
export function openEmbedded(addon?:string|URL):Embedded;
