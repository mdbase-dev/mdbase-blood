# Durable history for Node

The [Blood planner](history.md) decides what an edit means. This optional Node adapter stores the initial collection, ordered changes, receipts, conflict index and a restart checkpoint in one local SQLite file. Each handle owns a private native or WebAssembly session. A different process or backend can reopen the same file.

This is a separate store. It does not edit the Markdown directory it was seeded from or join a Connect collection. Keep the database, including journal files and backups, private. Old bodies and values remain in the log after changes and deletions. There is no encryption or history pruning.

## A restart with a lost reply

The local package includes the entry point `mdbase-blood/store`. Run this example in a writable directory using Node 22.18 or newer. The code assumes that `notes.sqlite` is new or was created by this example.

```js
import {openHistoryStore} from 'mdbase-blood/store';

const initial = {
  files: {'Fern.md':'---\nstatus: open\n---\nLook for spores.\n'},
  ids: {fern:'Fern.md'},
  body_cache: {max_entries:32, max_bytes:4194304}
};
const op = {op:'update', id:'fern', patch:{status:'done'}};
const write = {key:'phone-42', ifVersion:0, clock_ms:1767225600000};

const a = await openHistoryStore('notes.sqlite', {initial, backend:'wasm'});
try {
  await a.submit(op, write);
  await a.saveCheckpoint();
} finally {
  await a.close();
}

const b = await openHistoryStore('notes.sqlite', {backend:'native'});
try {
  const retry = await b.submit(op, write);
  console.log(retry.version, retry.replayed); // 1 true
  console.log((await b.read('Fern.md')).frontmatter.status); // done
  console.log(await b.verify()); // {version:1, commits:1, checkpoint:1}
} finally {
  await b.close();
}
```

An omitted initial state creates an empty collection. On reopen, omit it or supply the same original seed. Creation records the admission policy, defaulting to `synced`. Change neither the initial input nor the policy on a later open. To supply the WASM module yourself, use `{backend:'wasm', wasm:bytesOrModule}`. For a particular native executable use `{backend:'native', executable:path}`.

## Write and retry

Use `submit(ops, options)` for new API requests and `capture(ops, options)` for new external observations. These always enforce the stored submission policy. Use `append(ops, options)` and `extend(mutations, {key, ifVersion})` for already ordered changes from a trusted source. The latter two allow the caller to choose replay stages. Keep that choice and the session handle inside the trusted host.

Every write requires a nonempty `key`. Generate a new key for a new command and keep it until the outcome is known. Supply the original input again to retry, including the exact clock, seed, property order and metadata. A successful key remains bound to its serialized mutations. A repeat returns the original receipt, even if `ifVersion` is now stale. A different request with that key fails with `key_reused`. Failed commands reserve no key. After an interrupted call or an ambiguous I/O failure, ask for `receipt(key)` or retry with the original key.

- A commit returns `{key, from, version, entries, replayed}`. `from` is exclusive. One mutation advances the version by one regardless of how many operations it contains. A multi-mutation batch and its conflict entries are atomic.
- `version` is the version this handle last observed. `await refresh()` catches up explicitly. A normal read catches up automatically. Use `ifVersion` to commit only against a reviewed state. An unguarded write may be replanned after a concurrent commit.
- `preview` and `plan` do not publish. `read`, `query`, `executeBase`, `holder`, `deleted` and `lookup` use the current planner. They share the indexes for that handle.
- `changes({after, limit})` pages complete batches ending after a version. If the cursor is inside a batch, that whole batch is included. Use the last returned `version` as the next cursor. Each row includes its original `mutations` and `entries`.
- `conflicts()` lists unresolved sides with the originating key, version and zero-based ordinal. Submit `{op:'conflict_dismiss', id, mutation:key}` under a fresh write key to acknowledge the conflicts for that record in the named batch. This leaves content unchanged. Use `conflicts({includeDismissed:true})` to see historical entries and `dismissedBy`.

## Recovery and checks

The session prepares a candidate without holding a database lock. One short `BEGIN IMMEDIATE` transaction checks the head, records the keyed edits and conflict changes, and advances the version. If another writer already won, the adapter discards its private candidate. A guarded request then observes a mismatch or finds its original receipt. Without a guard the host retries against the newer state. One process can hold several handles. Close each with `await store.close()` before removing the file.

`checkpoint()` returns a portable in-memory state. `saveCheckpoint()` saves the current cut in SQLite without deleting any events. The next open checks the snapshot checksum and its corresponding log position, then replays just the remaining commands and compares their receipts. If a writer advances the head during the save, retry the save at the new version.

`verify()` independently replays from the initial state, verifies each receipt, checksum, version and checkpoint, and checks the materialized collection and conflict index. An audit can be expensive on a long log. `archive()` performs the same audit and returns a [portable record history](history.md). The portable format preserves ordered mutations and receipts. The database also retains retry keys, batch boundaries and acknowledgement lookup. Keep the original database for those features.

Checksums detect accidental damage. Anyone able to change all of the files can replace both data and checksums. Work with trusted local inputs and a filesystem that supports SQLite locking. The host assumes sole control of its schema. On unexplained verification errors keep an untouched copy of the file and its sidecars before investigating.

## Reproduce the checks

- `node --test test/store.test.mjs` checks competing writers, key reuse, rollback on a late SQL failure, cache recovery, conflict review, large unsigned metadata and damaged log detection.
- `make store-interrupt` kills a child at 40 boundaries across the two targets. The other target opens the database and retries the write. The child instruments the built-in SQLite module in the test process.
- `node scripts/store-race.mjs` starts four processes on one file and checks all accepted fields, batch identities and full replay.
- `node scripts/bench-store.mjs --size 50000 --rounds 32` measures creation, indexed edits, retries, saved checkpoints, peer restart and verification. On Linux it also reports the process write count from `/proc/self/io`. Native transport writes to the child’s stdin count toward this total. Set `MDBASE_TEST_DIR` to select the disposable test directory.
