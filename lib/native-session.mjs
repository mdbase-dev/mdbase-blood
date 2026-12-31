import { openLineProcess } from './line-process.mjs';
import { startSession, openWasmSession, initialHistory, folderBytes } from './session.mjs';
import { readFile } from 'node:fs/promises';
import { historyFactory } from './resident-history.mjs';
export const openHistory=historyFactory(openSession);

export function openNativeSession(files = {}, { executable = new URL('../build/mdbase', import.meta.url), ...options } = {}) {
  const mode=options[initialHistory]?.[folderBytes]?'--session-folder':'--session';
  return startSession(openLineProcess(executable,[mode]), files, options);
}

export async function openSession(files = {}, { backend = 'wasm', ...options } = {}) {
  if (backend === 'native') return openNativeSession(files, options);
  if (backend === 'wasm') return openWasmSession(await readFile(new URL('../build/mdbase.wasm', import.meta.url)), files, options);
  throw new RangeError('Expected wasm or native');
}
