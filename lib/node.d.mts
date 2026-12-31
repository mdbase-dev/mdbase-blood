import type { Engine, Files, HistorySeed, HistorySession, RecordHostOptions, MigrationOptions, MigrationPlan, Operations, Options, Plan, Session, TypePack, Version, WatchEvent } from './index.mjs';
export * from './index.mjs';

export function loadTypePack(engine: Engine, path: string | URL): TypePack;
export type Backend = 'wasm' | 'native';
export interface DirectoryOptions extends Options {
  /** Capture stable local file modification times when scanning. */
  fileTimes?: boolean;
  maxFiles?: number;
  maxBytes?: number;
}
export interface NativeOptions extends Options {
  executable?: string | URL;
}
export type SessionOptions = (Options & { backend?: 'wasm' }) | (NativeOptions & { backend: 'native' });
import type {PeerStart,LogStart,ReplicaSession,LogSession} from './replica-session.mjs';
export function openReplica(options:PeerStart & SessionOptions):Promise<ReplicaSession>;
export function openReplicaLog(options:LogStart & SessionOptions):Promise<LogSession>;
export interface Directory {
  readonly root: string;
  readonly files: Readonly<Files>;
  readonly mtimes?: Readonly<import('./index.mjs').ModificationTimes>;
  migration(options?:MigrationOptions):MigrationPlan & {apply():string[]};
  plan<const O extends Operations>(operations: O): Plan<O> & {
    /** Commits the privately held changes once, checking the full snapshot. */
    apply(): string[];
  };
}
export interface WatchBatch {
  version: Version;
  events: WatchEvent[];
  pending: boolean;
}
export interface WatchOptions extends DirectoryOptions {
  backend?: Backend;
  /** Default 1000. Use 0 for explicit single observation scans. */
  intervalMs?: number;
  /** At least 5000 for an external rename observation window. */
  windowMs?: number;
  signal?: AbortSignal;
  onChange?: (batch: WatchBatch) => void;
  onError?: (error: unknown) => void;
}
export interface DirectoryWatcher extends Pick<Session,'version'|'catalog'|'read'|'query'|'listBases'|'executeBase'|'explainBase'|'plan'|'snapshot'> {
  readonly root: string;
  readonly lastError: Error | undefined;
  readonly closed: boolean;
  refresh(): Promise<WatchBatch>;
  onChange(listener: (batch: WatchBatch) => void): () => void;
  onError(listener: (error: unknown) => void): () => void;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export function watchDirectory(directory: string, options?: WatchOptions): Promise<DirectoryWatcher>;
export interface Recovery {
  status: 'clean' | 'committed' | 'interrupted';
  id?: string;
  directories?: { name: string; original: boolean; identity: string }[];
  steps: { name: string; action: 'keep' | 'unchanged' | 'restore' | 'replace' | 'remove' }[];
  applied: boolean;
}
export function loadEngine(backend?: Backend): Promise<Engine>;
export function nativeEngine(executable?: string | URL): Engine;
export function openHistory(state?: HistorySeed, options?: SessionOptions & RecordHostOptions): Promise<HistorySession>;
export function openSession(files?: Files, options?: SessionOptions): Promise<Session>;
export function openNativeSession(files?: Files, options?: NativeOptions): Promise<Session>;
export function openDirectory(engine: Engine, directory: string, options?: DirectoryOptions): Directory;
export function recoverDirectory(engine: Engine, directory: string, options?: {apply?: boolean}): Recovery;
