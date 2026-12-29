import { readFileSync } from 'node:fs';
import { nativeEngine } from './native.mjs';
import { wasmEngine } from './engine.mjs';
export { openDirectory } from './directory.mjs';
export { recoverDirectory } from './journal.mjs';
export { nativeEngine } from './native.mjs';
export * from './index.mjs';

export async function loadEngine(backend = 'wasm') {
  if (backend === 'native') return nativeEngine();
  if (backend === 'wasm') return wasmEngine(readFileSync(new URL('../build/mdbase.wasm', import.meta.url)));
  throw new RangeError('Expected wasm or native');
}
export { openNativeSession, openSession } from './native-session.mjs';
