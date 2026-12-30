import type {Files, Options, Session, Source} from './index.mjs';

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
