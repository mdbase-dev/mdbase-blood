import { readFileSync } from 'node:fs';
import { startWatch } from './watch.mjs';
import { nativeEngine } from './native.mjs';
import { wasmEngine } from './engine.mjs';
export { loadTypePack } from './packs.mjs';
export { openDirectory } from './directory.mjs';
export { recoverDirectory } from './journal.mjs';
export { nativeEngine } from './native.mjs';
export * from './index.mjs';

export async function loadEngine(backend = 'wasm') {
  if (backend === 'native') return nativeEngine();
  if (backend === 'wasm') return wasmEngine(readFileSync(new URL('../build/mdbase.wasm', import.meta.url)));
  throw new RangeError('Expected wasm or native');
}
import {openSession} from './native-session.mjs';
import {replicaFactory} from './replica-session.mjs';
export { openNativeSession, openSession, openHistory } from './native-session.mjs';
export const {openReplica,openReplicaLog}=replicaFactory(openSession);

export async function watchDirectory(directory, options = {}) {
  const engine = await loadEngine(options.backend);
  return startWatch(engine,directory,{...options});
}
