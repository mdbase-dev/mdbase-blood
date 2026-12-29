import { readFileSync } from 'node:fs';
import { loadReplay } from './wasm.mjs';

const run = await loadReplay(readFileSync(new URL('../build/mdbase.wasm', import.meta.url)));
process.stdout.write(run(readFileSync(0)));
