// The transport is intentionally opaque. IDs, numeric spellings, order of
// mapping keys, and the distinction between absent and null are significant.
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {instantiate} from '../lib/wasm.mjs';
import {wasmTransport} from '../lib/session.mjs';

const worker = wasmTransport(await instantiate(await readFile(
  process.argv[2] ?? new URL('../build/mdbase.wasm', import.meta.url))));
try {
  const lines = createInterface({input:process.stdin,crlfDelay:Infinity});
  for await (const line of lines) {
    if (!process.stdout.write(worker.command(line)+'\n')) await once(process.stdout,'drain');
  }
} finally {
  worker.close();
}
