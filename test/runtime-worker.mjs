import { workerData, parentPort } from 'node:worker_threads';
import { RuntimeStore } from '../lib/runtime.mjs';
import { assertOK, engineFor } from './runtime-fixture.mjs';

const { backend, file, scope, context, commands, barrier } = workerData;
const db = new RuntimeStore(file, await engineFor(backend), scope);
const gate = new Int32Array(barrier);
parentPort.postMessage('ready');
Atomics.wait(gate, 0, 0, 30000);
try {
  const rows = [];
  for (const { worker, delivery } of commands) {
    const event = delivery && assertOK(db.step(context, delivery));
    const row = db.step(context, { op: 'claim', worker, lease_ms: 10000 });
    if (row.valid) {
      const dispatch = assertOK(db.step(context, { op:'next', run_id:row.run_id, worker, token:row.lease.token }));
      rows.push({ event, dispatch:dispatch.dispatch });
    } else {
      if (row.error?.code !== 'no_work') throw new Error(JSON.stringify(row));
      rows.push({ event });
    }
  }
  parentPort.postMessage(rows);
} finally {
  db.close();
}

