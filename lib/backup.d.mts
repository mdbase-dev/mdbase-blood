import type {Engine,Source} from './index.mjs';
import type {Head} from './replica.mjs';

type MaybeAsync<T>=T|Promise<T>;
export interface Backup {
  readonly collection:string;
  readonly head:Readonly<Head>;
  readonly archive:string;
  readonly bytes:number;
  readonly attachments:ReadonlyArray<Readonly<{revision:string;size:number}>>;
  get(revision:string):Uint8Array|undefined;
  restoreFiles(store:{put(key:string,bytes:Uint8Array):MaybeAsync<void>}):Promise<void>;
}
export const maxBackupBytes:number;
export function packBackup(engine:Engine,log:string|{serialize():MaybeAsync<string>},
  files?:{get(key:string):MaybeAsync<Uint8Array|undefined>}):Promise<Uint8Array>;
export function openBackup(engine:Engine,data:Uint8Array):Promise<Backup>;
export function zipBackup(wasm:Source,data:Uint8Array):Promise<Uint8Array>;
