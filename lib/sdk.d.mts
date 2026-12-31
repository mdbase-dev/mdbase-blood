import type {Engine} from './index.mjs';
import type {Replica,Transport,SyncResult,SyncOptions} from './replica.mjs';
import type {ReplicaSession} from './replica-session.mjs';
import type {ReplicaFolder} from './replica-folder.mjs';

/** Immutable plaintext bytes keyed by the full SHA-256 content revision.
 * Methods may be synchronous or asynchronous. Owners manage retention. */
export interface FileStore {
  has(revision:string):boolean|Promise<boolean>;
  get(revision:string):Uint8Array|undefined|Promise<Uint8Array|undefined>;
  put(revision:string,bytes:Uint8Array):void|Promise<void>;
}
export class MemoryFileStore implements FileStore {
  has(revision:string):boolean;
  get(revision:string):Uint8Array|undefined;
  put(revision:string,bytes:Uint8Array):void;
}
export interface TransferCount {count:number;bytes:number}
export interface LocalSyncResult extends SyncResult {
  /** Successful store writes in this sync. Absent when sharedFiles is omitted. */
  files?:{published:TransferCount;fetched:TransferCount};
}
export interface LocalOptions {
  /** A file store is required for uploads. Omit for remote-only metadata. */
  files?:FileStore;
  /** Opt in to exchanging plaintext attachment bytes with a trusted store
   * dedicated to this log. Requires log and files. No background polling. */
  sharedFiles?:FileStore;
  /** Live rooms and presence for clients on this host only. */
  rooms?:boolean;
  /** Caller-owned local log. Without one all writes stay pending. */
  log?:Transport;
  online?:boolean;
}

/**
 * The SDK is supplied by the app. Infer the exact Connector, client and
 * option types from its connect function, with no SDK import for other users.
 */
export type LocalHost<Options extends {connector:object},Client> =
  Options['connector'] & {
    readonly collection:string;
    readonly online:boolean;
    readonly lastSyncError:unknown;
    client(options?:Omit<Partial<Options>,'connector'>):Promise<Client>;
    /** Re-read the peer after out-of-band edits, issuing change notifications. */
    refresh():Promise<void>;
    goOffline():Promise<void>;
    sync(options?:SyncOptions):Promise<LocalSyncResult>;
    /** Close active ports, allowing SDK reconnect. */
    disconnect():void;
    /** Close all ports permanently. The caller retains the engine, peer and log. */
    close():Promise<void>;
  };
export function openSdkHost<Options extends {connector:object},Client>(
  sdk:{connect:(options:Options)=>Promise<Client>;wire:object;portPair:unknown;revisionOf:unknown},
  engine:Engine,peer:Replica|ReplicaSession|ReplicaFolder,options?:LocalOptions
):Promise<LocalHost<Options,Client>>;
