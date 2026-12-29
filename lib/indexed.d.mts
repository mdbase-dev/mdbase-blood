import type {Files, IndexOptions, Options, Query, Session, Source, Version} from './index.mjs';
export type IndexedOptions = Options & {index?:IndexOptions} &
  ({backend?:'wasm'; wasm?:Source}|{backend:'native'; executable?:string | URL});
export type IndexRefusal = 'unavailable'|'coverage'|'column'|'budget'|'body'|'shape'|'expression'|
  'field'|'types'|'order'|'diagnostics'|'window';
export type IndexExplanation =
  | {supported:false;reason:IndexRefusal}
  | {supported:true;columns:string[];check:string[];count:string[];window:string[]};
export interface IndexStats {
  version: Version;
  indexedVersion: Version|null;
  generation: string|null;
  records: number;
  /** SQLite allocation including free pages. */
  bytes: number;
  fields: string[];
  rebuilds: number;
  patches: number;
  projected: number;
  queries: number;
  hydrated: number;
  fallbacks: number;
  invalidations: number;
  last: IndexRefusal|'sqlite'|null;
  problem: string|null;
}
export interface IndexedSession extends Pick<Session,'version'|'catalog'|'snapshot'|'snapshotWithTimes'|
  'sync'|'observe'|'plan'|'run'|'execute'|'read'|'explain'|'profile'|'indexKeys'|'indexRows'|'indexManifest'|
  'query'|'page'|'pages'|'executeBase'|'explainBase'|'create'|'update'|'save'|'rename'|'delete'|'close'|typeof Symbol.asyncDispose> {
  stats(): IndexStats;
  rebuild(): Promise<IndexStats>;
  explainIndex(query?:Query): Promise<IndexExplanation>;
}
export function openIndexedSession(files?:Files,options?:IndexedOptions): Promise<IndexedSession>;
