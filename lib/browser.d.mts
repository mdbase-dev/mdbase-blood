import type {Files, Options, Session, Source} from './index.mjs';

/** A dedicated content-addressed attachment store shared across tabs. */
export function openBrowserFiles(options?:{database?:string}):Promise<{
  has(revision:string):Promise<boolean>;
  get(revision:string):Promise<Uint8Array|undefined>;
  put(revision:string,bytes:Uint8Array):Promise<void>;
  close():void;
}>;

export interface SavedCollection {
  readonly name: string;
  /** Stable across edits and unique across delete/recreate. */
  readonly id: string;
  readonly version: number;
  /** Number of source files. */
  readonly count: number;
  /** UTF-8 bytes in paths and contents, excluding storage overhead. */
  readonly bytes: number;
  /** Unix time in milliseconds. */
  readonly created: number;
  readonly updated: number;
}

export interface SavedSession extends Session {
  readonly version: number;
  readonly info: SavedCollection;
  /** Read a newer commit from another tab. False when already current. */
  refresh(): Promise<boolean>;
}

export interface BrowserLibrary {
  list(): Promise<SavedCollection[]>;
  create(name: string, files?: Files, options?: Options): Promise<SavedSession>;
  open(name: string, options?: Omit<Options,'mtimes'>): Promise<SavedSession>;
  /** A stale version or different identity cannot remove the current copy. */
  remove(expected: SavedCollection): Promise<void>;
  /** Close sessions first. */
  close(): void;
}

export class BrowserStoreError extends Error {
  constructor(code: string, message: string);
  readonly code: string;
}

export function openBrowserLibrary(bytes: Source, options?: {database?: string}): Promise<BrowserLibrary>;

import type {ReplicaSession, LogSession, LogStart, PeerStart} from './replica-session.mjs';

export interface SavedReplicaInfo {
  readonly name:string;
  readonly id:string;
  readonly kind:'log'|'peer';
  readonly collection:string;
  readonly device?:string|undefined;
  /** Durable local version. Separate from the shared sequence. */
  readonly version:number;
  readonly seq:number;
  readonly hash:string;
  readonly pending:number;
  readonly created:number;
  readonly updated:number;
  /** Version of the latest complete archive. */
  readonly base:number;
  /** Number of stored journal rows including the archive. */
  readonly count:number;
  /** UTF-8 bytes in the stored archive and command text. */
  readonly bytes:number;
  readonly checksum:string;
}
interface SavedHandle {
  readonly info:SavedReplicaInfo;
  readonly version:number;
  refresh():Promise<boolean>;
}
export type SavedReplica = ReplicaSession & SavedHandle;
export type SavedReplicaLog = LogSession & SavedHandle & {
  /** Publish an exact extension as a single IndexedDB transaction. */
  extend(archive:string,options?:import('./index.mjs').CheckVersion):
    Promise<{added:number;head:import('./replica.mjs').Head}>;
};
export interface ReplicaLibrary {
  list():Promise<SavedReplicaInfo[]>;
  create(name:string,options:PeerStart):Promise<SavedReplica>;
  createLog(name:string,options:LogStart):Promise<SavedReplicaLog>;
  open(name:string):Promise<SavedReplica>;
  openLog(name:string):Promise<SavedReplicaLog>;
  remove(expected:SavedReplicaInfo):Promise<void>;
  /** Check every identity and version and remove the group atomically. */
  removeMany(expected:readonly SavedReplicaInfo[]):Promise<void>;
  close():void;
}
export function openBrowserReplicas(bytes:Source,options?:{database?:string}):Promise<ReplicaLibrary>;
