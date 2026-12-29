// A separate process dies with either an open SQLite write transaction
// or a committed provider effect and no recorded action outcome.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../lib/runtime.mjs';
import { assertOK, engineFor } from './runtime-fixture.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
if (input.point === 'before_commit') {
  const store = new RuntimeStore(input.file, await engineFor(input.backend), input.scope);
  store.atomic(input.context, apply => {
    const row = assertOK(apply(input.delivery));
    if (!row.run_ids.length) throw new Error('Nothing staged');
    if (Object.keys(store.snapshot().runs).length !== row.run_ids.length) throw new Error('Unstaged run');
    process.exit(77);
  });
} else if (input.point === 'after_provider_effect_before_result_commit') {
  const db = new DatabaseSync(input.file);
  db.exec('CREATE TABLE effect (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  db.prepare('INSERT INTO effect VALUES (?,?)').run(input.id, input.value);
  db.close();
  process.exit(78);
} else throw new Error('Unknown crash point');

