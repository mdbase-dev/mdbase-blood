import type { Engine, Files, Operations, Options, Plan, Session } from './index.mjs';
export * from './index.mjs';

export type Backend = 'wasm' | 'native';
export interface DirectoryOptions extends Options {
  maxFiles?: number;
  maxBytes?: number;
}
export interface NativeOptions extends Options {
  executable?: string | URL;
}
export type SessionOptions = (Options & { backend?: 'wasm' }) | (NativeOptions & { backend: 'native' });
export interface Directory {
  readonly root: string;
  readonly files: Readonly<Files>;
  plan<const O extends Operations>(operations: O): Plan<O> & {
    /** Commits the privately held changes once, checking the full snapshot. */
    apply(): string[];
  };
}
export interface Recovery {
  status: 'clean' | 'committed' | 'interrupted';
  id?: string;
  steps: { name: string; action: 'keep' | 'unchanged' | 'restore' | 'replace' | 'remove' }[];
  applied: boolean;
}
export function loadEngine(backend?: Backend): Promise<Engine>;
export function nativeEngine(executable?: string | URL): Engine;
export function openSession(files?: Files, options?: SessionOptions): Promise<Session>;
export function openNativeSession(files?: Files, options?: NativeOptions): Promise<Session>;
export function openDirectory(engine: Engine, directory: string, options?: DirectoryOptions): Directory;
export function recoverDirectory(engine: Engine, directory: string, options?: {apply?: boolean}): Recovery;
