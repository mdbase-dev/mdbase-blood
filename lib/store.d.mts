import type {HistoryArchive, HistoryEdits, HistoryMutation, HistoryOptions, HistoryReceipt, HistorySeed, HistorySession,
  RecordConflict, RecordHostOptions, Source, SubmitOptions} from './index.mjs';

export type StoreOptions = RecordHostOptions & {
  /** Initial state for creation. When reopening, this must match the original input if supplied. */
  initial?: HistorySeed;
} & ({backend?:'wasm'; wasm?:Source} | {backend:'native'; executable?:string | URL});
export interface WriteKey {key:string; ifVersion?:number}
export interface Commit {
  key:string;
  /** Exclusive starting version and inclusive ending version. */
  from:number;
  version:number;
  entries:HistoryReceipt[];
  replayed:boolean;
}
export interface ChangeBatch extends Omit<Commit,'replayed'> {
  mutations:HistoryMutation[];
}
export interface StoredConflict {
  key:string;
  version:number;
  ordinal:number;
  conflict:RecordConflict;
  dismissedBy:string|null;
}
export interface HistoryStore extends Omit<HistorySession,'append'|'extend'|'submit'|'capture'> {
  readonly version:number;
  refresh():Promise<number>;
  saveCheckpoint(options?:{ifVersion?:number}):Promise<number>;
  submit(ops:HistoryEdits,options:SubmitOptions & WriteKey):Promise<Commit>;
  capture(ops:HistoryEdits,options:SubmitOptions & WriteKey):Promise<Commit>;
  append(ops:HistoryEdits,options:HistoryOptions & WriteKey):Promise<Commit>;
  extend(mutations:readonly HistoryMutation[],options:WriteKey):Promise<Commit>;
  receipt(key:string):Promise<Commit|undefined>;
  changes(options?:{after?:number; limit?:number}):Promise<ChangeBatch[]>;
  conflicts(options?:{includeDismissed?:boolean}):Promise<StoredConflict[]>;
  verify():Promise<{version:number;commits:number;checkpoint:number|null}>;
  archive():Promise<HistoryArchive>;
}
export function openHistoryStore(path:string | URL,options?:StoreOptions):Promise<HistoryStore>;
