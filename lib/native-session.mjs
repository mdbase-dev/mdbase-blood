import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startSession, openWasmSession } from './session.mjs';
import { readFile } from 'node:fs/promises';
import { historyFactory } from './resident-history.mjs';
export const openHistory=historyFactory(openSession);

export function openNativeSession(files = {}, { executable = new URL('../build/mdbase', import.meta.url), ...options } = {}) {
  const child = spawn(executable instanceof URL ? fileURLToPath(executable) : executable, ['--session']);
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  let error, stderr = '';
  const pending = [];
  const fail = reason => {
    error ??= reason;
    for (const waiter of pending.splice(0)) waiter.reject(error);
  };
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.on('error', fail);
  child.stdin.on('error', fail);
  lines.on('error', fail);
  lines.on('line', text => {
    const waiter = pending.shift();
    if (!waiter) fail(new Error('Unsolicited reply from Blood session'));
    else waiter.resolve(text);
  });
  const finished = new Promise(resolve => child.once('close', (code, signal) => {
    fail(new Error('Blood session exited with ' + (signal || code) + '\n' + stderr));
    resolve();
  }));
  return startSession({
    command(message) {
      if (error) throw error;
      if (Buffer.byteLength(message) > 128 * 1024 * 1024) throw new RangeError('Input exceeds 128 MiB');
      return new Promise((resolve, reject) => {
        pending.push({resolve, reject});
        child.stdin.write(message + '\n');
      });
    },
    close() {
      child.stdin.end();
      return finished;
    }
  }, files, options);
}

export async function openSession(files = {}, { backend = 'wasm', ...options } = {}) {
  if (backend === 'native') return openNativeSession(files, options);
  if (backend === 'wasm') return openWasmSession(await readFile(new URL('../build/mdbase.wasm', import.meta.url)), files, options);
  throw new RangeError('Expected wasm or native');
}
