# Host a Markdown folder

`mdbase-blood/local` is an asynchronous Node library for the on-disk collection API of [mdbase](https://mdbase.dev). It keeps a Blood session alive for repeated reads and writes. Each open handle uses a dedicated worker. With `backend:"wasm"` (default) or `"native"` the worker supplies the clock, entropy, SQLite, file operations and a Linux lock helper. With `backend:"standalone"` it starts the [Blood folder host](library.md), which handles the complete operation including SQLite. Build the latter with `make native-library`. There is no cloud account or background service.

Use a disposable, trusted local folder. An existing collection with no configuration must be initialized explicitly. Build both targets and run [the example](../examples/local.mjs) with Node.js 22.18 or newer on Linux.

```sh
make all
make local-demo
```

This example creates and removes its own directory. It installs a task definition, creates a typed task and a plan together, follows a revision-guarded rename and checks the link rewrite. It then races an outside edit with an API save, closes the collection, reopens it on the other engine and resolves the two versions.

## Open, read and edit

```js
import {Collection} from 'mdbase-blood/local';

const db = await Collection.init('travel', {name:'Travel', timezone:'UTC'}, {backend:'wasm'});
try {
  const old = await db.get('Maps.md');
  if (!old) {
    await db.create({path:'Maps.md', frontmatter:{copies:1}, body:'Pick up maps.\n'});
  } else {
    await db.update(old, {ifRevision:old.revision, set:{copies:2}});
  }
  const page = await db.query({where:'copies > 0', include_body:true});
  console.log(page.records.map(r => [r.path, r.body]));
} finally {
  await db.close();
}
```

`init` can create the collection directory and metadata. Use `Collection.open(root, options)` to require an existing `mdbase.yaml`. Select `backend: 'native'` for a child process or `'wasm'` for a module in the worker. Both modes need the packaged native helper for the OS lock. The independent browser [snapshot and session APIs](sessions.md) work without a local executable.

- `get` accepts a path, `{id}`, `{path}` or a returned record. `document` gives the complete text. Missing records return `null`. Use record IDs for references across moves. Passing a record identifies the target. Supply `ifRevision` separately to reject stale writes.
- `query` returns `{records, complete, issues}`. Use `types`, CEL `where`, `order_by`, `limit` and `offset` to select records. `links` returns outgoing targets and the IDs of backlink sources. `catalog`, `types`, `validate` and `validateOne` expose the current definitions and issues.
- `create`, `update`, `replace`, `rename` and `delete` change the folder immediately. `rename(record, path, {updateRefs:true})` also rewrites dependencies. `batch` takes a list of operations and publishes the accepted changes together through a [recoverable file journal](recovery.md). A non-cooperating external reader may see the individual file installations.
- Catch `MdbaseError` and check `code`, `help` and `details`. A conflict can leave a newer outside version visible on the next read. A failed operation that could not recover its state requires closing and reopening. See [the complete types](../lib/local.d.mts).
- Always await `close()`, including after a failure. `Symbol.asyncDispose` is also available. Calls queue in order for the life of the handle.

The optional [`stateJournal` setting](recovery.md#choosing-the-sqlite-journal) persists SQLite WAL or rollback journaling for the state database. It is independent of `writeCheck`. Omit it to keep the stored mode. A separate [`commitMode: 'sqlite'` option](recovery.md#sqlite-decisions-for-single-edits) uses one SQLite transaction for a single same-path edit. It applies only to the current handle.

## Editors and moves

The worker observes the folder at open, on `rescan()` and after certain conflicts. There is no background polling. Call `rescan()` after outside changes. A missing file can be the first half of a move. The host gives it up to three seconds to arrive at a new path. Call `settle(5000)` to finish outstanding moves. A shorter deadline can return `false`. Stable paths match first, then unique filesystem identities including birth time, then unique revisions. Ambiguous identical copies do not provide reliable rename evidence.

`changes()` starts a cursor at the current point. Pass it to `changes(cursor)` for pages of up to 1,000 record notifications. Keep the returned cursor, and if `reset` is true, rebuild from a query. The in-memory window holds up to 10,000 notifications, and cursors expire across reopen. This is a change feed for a local client. Use [the durable history store](store.md) for recorded transactions and keyed retries.

For an ordinary save the default `writeCheck: 'folder'` rechecks all relevant file bytes. Linux editors can opt into [notification checks](recovery.md#hosted-folder-save-checks) with `writeCheck: 'events'`. This still checks the files being saved and known resources. It can miss outside writes through memory mappings, external hard links or network mounts. [Targeted checking](recovery.md#hosted-folder-save-checks) is an opt-in tradeoff for an editor with its own refresh schedule. Untouched notes and newly discovered definitions can stay stale until your next scan. Even in this mode a structural write still uses a full check.

### Two people save the same record

A single update or replacement colliding with a separate edit at the same path can leave both versions intact. The external text stays at the original path while `get` and `document` expose the API version. `holds()` lists the conflicts with IDs and paths. They persist across close and reopen. Inspect both versions before calling `resolveHold(id, resolution)`.

| Resolution | Effect |
| --- | --- |
| `{how:'keep_mine'}` | Accept the outside editor's text at the original path. |
| `{how:'take_theirs'}` | Write the API version to the original path. |
| `{how:'keep_both'}` | Keep the API version and preserve the outside text in a dated sibling. |
| `{how:'use', text}` | Apply the supplied complete document. |
| `{how:'delete'}` | Delete the record. |

Resolutions pass through normal validation. Multiple affected records, unrelated concurrent changes, a rename or a deletion can require a new scan and an explicit retry. `status()` reports holds. The local-only pending and unresolved sync counts are zero.

## Ingestion and local state

For native and Wasm Node sessions, a clean folder observation can travel as a [single header and the original document bytes](architecture.md#opening-a-node-folder). Reopening still reads the folder and verifies the identity map. [Measured times](folder-performance.md#opening-a-node-folder) include process startup and admission.

- The regular snapshot budget is 100,000 entries and 64 MiB of source. `constrained:true` lowers it to 10,000 entries and 16 MiB. The encoded engine request also has a 128 MiB limit. Linux can collect a complete initial view in Blood. Unsupported paths, missing birth metadata, oversized inputs and invalid UTF-8 use a per-file scan with diagnostics.
- On Linux, a rescan can compare a native list of names, device and inode numbers, sizes and nanosecond change and modification times with a previous view. It rereads changed files. Layout changes, blocked sources, unsupported observations and races go through the full reader. Like the per-file reader, this relies on ordinary local filesystem timestamps for refresh. A rescan can miss a write whose complete metadata stamp did not change. The default pre-commit check always compares bytes.
- `scanReport()` identifies skipped inputs and refused catalog changes. An unaccepted outside record over 1 MiB, a nonportable name or invalid UTF-8 cannot be silently overwritten by a normal API edit. A larger API-authored record can reopen if the accepted digest and exact bytes agree. The last accepted record may remain visible while its disk path is blocked.
- A tracked definition or configuration file can use up to 1 MiB. The combined registry can use 8 MiB across 1,024 files. Blood checks dependent operations and the intermediate catalog if changes must cross the 1,000-operation boundary. A rejected scan retains the last accepted view, including record text. Repair the files and rescan. The accepted catalog can be empty after a failed first scan.
- `.mdbase/blood/blood-v1.sqlite` contains UUIDs, path aliases, file metadata, a pending journal decision and **one plaintext copy of accepted document contents**. Protect it like the notes. A held API save may be present only there. Use `stateDir` to select a private directory on a trusted local filesystem. A custom location binds to the root filesystem identity. The store is independent of the Rust library's IDs and cache. Do not swap their databases or mix hosts on an active collection.
- The OS lock at `.mdbase/host.lock` coordinates library and command-line writers. A descriptor for another app can block opening. `takeOver:true` can override a leftover descriptor after the other host has closed. It cannot override the OS lock. If a process dies during a batch, reopen with the same state location so the journal and identity update can be reconciled. Back up the folder and state together before manual recovery.

The three backends share the same local identity store and accepted bytes. You can switch at a close and reopen. Blood clients can also import [LocalFolder](library.md#link-it-into-a-blood-application) and own the host directly.

## Try the existing JavaScript package

The [adapter](../lib/local-adapter.mjs) implements the open, init, attach and call interface of `@mdbase-dev/mdbase` 0.5.0. You can run its Node wrapper with an absolute `MDBASE_NATIVE` path to that module. Set `MDBASE_BLOOD_BACKEND=native` to switch the worker from WASM to native. For the browser helper surface see [the WASM ABI](helpers.md). The wrapper and reference Rust addon are not required for normal use.

```sh
make node-oracle
make local-parity
make local-race
node --no-warnings scripts/local-race.mjs --reference
node scripts/bench-local.mjs --size 1000 --reference --runs 5
node scripts/bench-local.mjs --vault --reference --runs 3
node scripts/bench-local.mjs --vault --targets --runs 3
```

The [paired performance report](folder-performance.md) includes the standalone host and a test of Blood planning inside Rust storage. It times both reopening and the first read and queries after that reopen.

The optional oracle build uses the pinned Connect checkout. The vault commands read the sibling test vault, migrate in memory and write fresh temporary copies. `make local-parity` runs the unmodified upstream tests and differential traces. It also checks staged app declarations when `build/apps/*.json` exists.

The race test launches both Blood backends in separate processes on one disposable directory. In each of 12 rounds, a single host opens the directory, the loser retries with takeover enabled, and eight saves on the winner compete with the same revision. The test checks the one accepted edit, seven conflicts, change cursor, stable ID and exact bytes. Four winning processes die by SIGKILL before close. The optional `--reference` run adds the Rust client as a contender, then holds its lock while both Blood hosts try to open. Rust and Blood each keep their own database.

The current hosts have a few known differences. Blood can expose a collision hold immediately while Connect can surface it after scanning and settling. Blood refuses writes to blocked external files even in cases where the pinned Rust library can report success without changing their disk bytes. When an identical rejected schema reappears after repair, Blood defers the entire round again. The reference can admit an unrelated note edit against its previous registry. The comparison checks both outcomes explicitly and reports them separately.
