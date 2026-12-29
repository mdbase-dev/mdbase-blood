import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngine } from './engine.mjs';

export function nativeEngine(executable = new URL('../build/mdbase', import.meta.url)) {
  const file = executable instanceof URL ? fileURLToPath(executable) : executable;
  return createEngine(input => {
    const child = spawnSync(file, [], { input, maxBuffer: 256 * 1024 * 1024 });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error('Blood exited with ' + (child.signal || child.status) + '\n' + child.stderr);
    return child.stdout;
  });
}

