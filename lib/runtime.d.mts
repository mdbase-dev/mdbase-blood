import type { Diagnostic, Engine, Fields, Operation } from './index.mjs';

export interface Context {
  now?: string;
  clients?: unknown;
  policy?: unknown;
  capabilities?: readonly string[];
  [key: string]: unknown;
}
export type Transition =
  | { valid: true; [key: string]: unknown }
  | { valid: false; error?: Diagnostic; diagnostics?: Diagnostic[]; [key: string]: unknown };
export type Apply = (command: Operation) => Transition;

export class RuntimeStore {
  constructor(file: string | URL | Uint8Array, engine: Engine, scope: string);
  snapshot(): Fields;
  /** The callback runs inside a SQLite transaction. Throw to roll back. */
  atomic<R>(context: Context, operation: (apply: Apply) => R & (R extends PromiseLike<unknown> ? never : unknown)): R;
  step(context: Context, command: Operation): Transition;
  close(): void;
}
