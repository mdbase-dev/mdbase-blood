# A local folder through the Connect SDK

`make data-cli` builds a Linux process that speaks the Connect SDK's framed CBOR protocol. Each process has one peer, a single folder and the same exclusive lease as the [folder library](library.md). No daemon, network listener or account is involved. Use it only with a trusted local caller and a disposable copy of a collection.

```js
import * as sdk from '@mdbase-dev/sdk/thin-client';
import { openStdioFolder } from 'mdbase-blood/stdio';

const session = await openStdioFolder(sdk, './notes', { apply: true });
try {
  const c = session.client;
  const page = await c.query({ limit: 10 }, { include: { body: true } });
  const note = page.records[0];
  if (note) {
    const w = await c.update(note, {
      ifRevision: note.revision,
      patch: { reviewed: true }
    });
    console.log((await w.published).records[0].revision);
  }
} finally {
  await session.close();
}
```

For an installed application, build the archive with `make package HOST_LIBRARY=1` and install `build/mdbase-blood-0.1.0.tgz` alongside the SDK. This includes the host for the build machine. `make sdk-installed` tests an offline npm installation in a disposable directory, writes a note through the pinned SDK and reopens it with the default executable. A source-only build can supply its own executable via `binary`.

Set `threads: 2` or `threads: 4` to opt into [parallel indexing](folder-performance.md#first-sorted-page) and [protected folder checks](folder-performance.md#concurrent-checks-before-a-save) on Linux. `threads: 1` forces serial execution. The four-worker option also [opens small files concurrently](folder-performance.md#reading-the-folder-on-startup). The choice applies only to that session's process. Omit it to inherit `BLOOD_THREADS`.

The bridge starts `build/mdbase-data serve --stdio -C ./notes`. `apply: true` adds `--apply`. Without it both the SDK and the binary enforce a viewer grant. The SDK also disallows preflights for viewers. Set `binary` for a different executable or `stateDir` for the profile used to check daemon registrations. Folder state stays in `.mdbase/blood`. The adapter pipes bytes between the SDK and the process. Blood decodes, plans, journals and answers each request. The frame format is a four-byte big-endian length followed by one `mdb-cbor/1` message, up to 16 MiB.

With `apply: true`, ordinary edits use full folder checks by default. To opt into [Linux notification checks](recovery.md#hosted-folder-save-checks), pass `writeCheck: 'events'` or start `mdbase-data serve --stdio --apply --write-check events`. Known resources and edit targets are always checked. Lost coverage or an unexpected path forces a complete check. Writes via memory mappings, outside hard links or remote mounts can escape notification. Use `'folder'` when those writers may be present. Read-only mode ignores the selected policy and still rejects mutations. This server accepts only `folder` and `events`.

To change the persistent SQLite state journal use [`stateJournal`](recovery.md#choosing-the-sqlite-journal) with `apply: true`. The [SDK timing comparison](folder-performance.md#notification-checks-in-an-sdk-client) includes guarded writes on tmpfs and on a shared drive.

For a single same-path update or replacement, `commitMode: 'sqlite'` or `--commit-mode sqlite` lets [one SQLite commit decide the save](recovery.md#sqlite-decisions-for-single-edits). It requires write access. A retry with the same mutation and ID returns the saved receipt if SQLite committed. The default is `journal`. All modes keep the selected outside-edit checks.

## Supported operations

- API 1.0 through 1.3 handshake, path-scoped local collection identity, status, record lookup by UUID or path, sorted and paged queries, selected values, links and backlinks. Cursors are tied to the open view. Refresh the query on `cursor_stale`.
- Catalog discovery with optional definitions, contract summaries, temporal typing, paged resources and validation. Whole-collection validation walks UUIDs in pages of at most 1,000 records, 4,096 issues and 1 MiB. A targeted call preserves order and repeated references.
- `getContract` and `queryContract`, including filtered, ordered pages and per-implementation diagnostics. Contract creates and updates map fields and removals into guarded record operations against the accepted catalog. Changing the filter, order or folder view invalidates the page cursor.
- The SDK's native AppBases operations for view discovery, pinned sources, selection, execution and windows. They use the same framed connection. A discovery cursor is single-use and belongs to that connection. Equal sort keys follow UUID order across renames. The folder process also reports unreadable views on request.
- `client.files.listPage`, `list`, `get`, `download` and `downloadStream` for ordinary local files up to 64 MiB. File pages and revision guards reflect disk bytes. A stream pins the bytes it read across external changes and sends up to four 1 MiB chunks before waiting for acknowledgements. A client can have eight streams with 128 MiB of snapshots in total. Discovery skips private and nested collections, links, configuration and paths reserved for text ingestion. An imported file gets an ID derived from the physical file and root. It can keep that ID through a rename within the same filesystem.
- Reviewed type-pack installation, explicit adoption, upgrade and a guarded `mdbase.lock.yaml`. A change after review requires a fresh plan. The definitions and lock are in one journal entry.
- Type creation and guarded resource replacement or deletion. Definitions and ordinary record edits can share one atomic batch. The host rejects removal of `mdbase.yaml`, changes that would reclassify existing files, invalid catalogs, unsafe paths and a set of definitions outside the folder's reopening limits.
- Atomic create, update, live update, document replacement, delete and rename operations, including body edit triples, revision guards, list edits and link repair. Raw `submit` uses SDK wire values, including `Map` for frontmatter. High-level methods take ordinary JS objects.
- A write grant permits `preflightRename`, `preflightDelete` and `dryRun` with no file changes or durable receipt. The process verifies that the whole response can be encoded before committing any files.
- An accepted write is already confirmed and published to this folder. Like Connect's local-only host, it omits the receipt's optional `seq` because there is no replicated log position. This does not acknowledge a server or another replica. A stale revision, external edit, unresolved hold or losing merge fails explicitly. A conflicting SDK write cannot silently become a held local version. The SDK can inspect and resolve holds left by the folder library.

## Importing an existing document

A writable local peer advertises `submit-external-source-v1` when the SDK asks for it. Use `source: 'external'` to mirror existing text into a collection while keeping author-supplied IDs, dates, comments and line endings. The SDK's operation ID is a record UUID, separate from any `id` field in frontmatter. Keep it and the mutation ID stable across retries. For a new path use `new` alone. For deletion use `base` and omit `new`.

```js
const note = await client.get({path: 'tasks/desk.md'}, {include: {document: true}})
const write = await client.submit([{
  kind: 'document',
  id: note.id,
  base: {path: note.path, doc: note.document},
  new: {path: note.path, doc: importedText},
  ifRevision: note.revision,
}], {source: 'external', mutationId, include: {document: true}})
await write.confirmed
```

Give this option only to a trusted importer. This is a write to the destination folder. Ordinary outside edits to an open folder already use the scanner. An external document skips API lifecycle rules and single-record schema validation even with `validation: 'error'`. A note can contain malformed YAML or missing required fields. Use normal API methods to edit fields and enforce the schema. A generic create, update, rename, delete or definition edit in an external batch returns `invalid_request / external_op`. The file operations supported by the folder still require their usual guards.

The host applies revision checks, path and size limits, atomicity, outside-edit checks, publication and recovery in either mode. Read-only pipes cannot request external previews. The host includes the source mode in the receipt key check. Reusing a confirmed import's mutation ID for an API request gives `conflict / mutation_reused`. In the same test Connect's local replica returned the previous confirmation. Neither host changed the note on this retry.

[Tests with both hosts](../test/sdk/external.mjs) compare reads, resulting bytes, rejection details, restart and retry. They include a byte-order mark, Unicode, CRLF, comments, an invalid schema value and invalid YAML. Raw SDK frames exercise mixed success with per-operation IDs. The Linux interruption suite kills a two-note import at six journal and SQLite stages, then checks recovery and retry using the native and Node/Wasm folder hosts.

## Attachments in a real folder

The file API uses ordinary files in the directory. This example assumes `apply: true` and a fresh destination.

```js
const files = session.client.files;
const upload = await files.upload('maps/Loch.jpg', bytes, { mutationId: sdk.uuidv7() });
await upload.confirmed;
const file = await files.get(upload.fileId);
const saved = await files.move(file, 'archive/Loch.jpg', {
  updateRefs: true, ifRevision: file.digest
});
await saved.confirmed;
const moved = await files.get(file.id);
const copy = await files.download(moved);
```

- `upload` can take a `Uint8Array` or a `Blob`. Supply `fileId` and `ifRevision` to replace an existing file. A new upload cannot silently overwrite an occupied path. `files.delete(view)` checks the revision captured in that view. Reusing a mutation ID with different content fails.
- Transfers can resume by chunk index on the same connection. Each upload expires after 15 minutes idle. One connection accepts eight incomplete uploads totalling up to 128 MiB, with 1 MiB chunks and a 64 MiB file limit. The buffer stays in process memory until commit or cancellation. After disconnect, retry from the start with the same mutation ID to recover a lost reply.
- `move` defaults to repairing references. External edits and holds have the same protection as ordinary folder writes. A folder has no distributed file-conflict log.
- A successful file publication receives a positive `FileView.confirmedSeq` in a local SQLite sequence. Obsidian checks this field before using the file as a confirmed copy. The sequence is allocated together with identity and receipt, including during recovery. The host returns it only when the verified bytes, native identity, UUID and path still match that publication. An ordinary outside file, a different digest at the same name, or an older database missing that proof returns zero. Restoring the same bytes at the same path and identity matches the published content again. Replaying a receipt cannot advance the position. Deletion removes the binding without reusing its position. This field concerns the current local file only. It conveys no remote acknowledgement and cannot be compared to a replicated cursor or a note revision.
- A file write upgrades the side database to format 5. It keeps the UUID associated with a filesystem identity through SDK moves and replacements. External in-place changes and renames keep that identity. An outside program that swaps in a new inode creates a distinct file. Deleting the database loses the mappings and retry receipts. The native and Node/Wasm hosts understand format 5. Earlier builds refuse it.
- Discovered and newly uploaded attachments have version 8 UUIDs. An SDK record create or document replacement that supplies a version 8 UUID checks the current file inventory and refuses reuse of a live file ID, including during a dry run. The standard version 7 create has no extra file scan.
- Asking for links or reading a file activates attachment discovery on this connection. `get`, `query`, `resolveLinks` and live query projections can then resolve an explicit image path to a file UUID. Use `![[/photo.jpg]]` for a file at the collection root. A bare `![[photo.jpg]]` searches record IDs and names. The folder host adds a leading slash when link repair would otherwise produce a bare wiki name for a file. Synced planning preserves Connect's original spelling. Refresh observes external renames and replacement bytes. The change feed reports the old and new path of a move at the same version. A text-only subscription never needs to scan for attachments.
- Discovery skips symbolic and multiply linked files. It also skips nested collections, internal directories and paths claimed by text ingestion. A rejected transfer never publishes a partial file. New uploads start with owner-only permissions. Replacements and moves preserve the file's permission bits.

### Moving files with notes

A single `client.submit` can combine `file_move` and `file_delete` with creates, note edits, deletions and definitions. This example moves a map, repairs existing references and creates a note pointing to the new name. The preview uses the proposed file names when resolving links.

```js
const map = await client.files.get({path: 'maps/Loch.JPG'})
const mutationId = sdk.uuidv7()
const ops = [
  {kind: 'file_move', id: map.id, from: map.path, to: 'archive/Bay.jpg',
    updateRefs: true, ifRevision: map.digest},
  {kind: 'create', id: sdk.uuidv7(), path: 'Trip.md', body: '![[archive/Bay.jpg]]\n'}
]
const include = {links: true}
const preview = await client.submit(ops, {mutationId, include, dryRun: true})
console.log(preview.receipt.records[0].links)
const saved = await client.submit(ops, {mutationId, include})
await saved.published
```

The host observes the directory once for planning, checks the complete effects against the requested file operations and verifies the observed files again before installing them. The whole batch shares a journal, commit marker and mutation ID. A rejected final operation discards every speculative change. External programs can see intermediate directory entries during installation. Keep the same operations and mutation ID after a lost reply.

Use disjoint file paths and one operation per file. A move cannot take over an occupied destination, even when the same request deletes it. The total content of files moved in a batch is limited to 128 MiB. Individual files retain the 64 MiB limit. Uploads have a separate streaming API and commit independently.

Format 5 retains the single-file representation for a single change. A group uses a list of file descriptors in the pending SQL row. Earlier format 5 hosts reject the list during recovery. Finish recovery with an updated native or Node host before switching back. Both hosts check the complete set of bytes, names and IDs before completing a pending group. If an outside program changes the committed bytes before recovery, preserve both copies and reconcile the unexpected change before retrying.

## Per-operation receipts

`client.submit(ops)` is atomic. An importer using the SDK's lower-level
`wire.submitParams` codec can set `allowPartial: true` to process up to
1,000 operations in order. Each gets its own commit, revision checks,
journal and receipt. A later operation sees earlier successful writes.
A planner refusal leaves that group unchanged and the host continues
with the next group. Each dry run sees the same starting collection.

Use a distinct `mutationIds` entry per operation, and keep that list before
sending. A singular `mutationId` is invalid in this mode. The host can
generate IDs if none were supplied, but a caller that loses the response
then has no retry keys. The host checks the whole envelope, ID list,
accepted keys and source document budgets before the first group.
Storage, publication or transport failure can still leave a prefix
committed. Retry the identical request with the same IDs after recovery.

If all projections together exceed the frame or encoding limits, the
reply still carries every decision in order. It can omit optional records
and abbreviate a large error. Request `receipt(id)` for the stored
decision or `get` for the current record. Oversized previews fail without
committing. Tests cover earlier successes surviving a later refusal and
eight process kills in the second commit, with native and Wasm recovery.

## Following a folder

`client.live(query, {include})` sends a snapshot, then incremental updates to membership, records, order and metadata. Complete projected records are compared, including resolved links. `live.setQuery` replaces the window. Close subscriptions with `live.close()`. A connection allows up to 32 active queries and 4 MiB of query parameters.

`client.changes({cursor, limit})` pages through the in-memory folder feed. A page can end partway through a commit. Keep the returned cursor, including its offset. The feed retains 10,000 events from the current host. An expired or foreign cursor returns `reset: true` and requires a fresh read. A new host can have an empty feed even when the folder contains records. `client.watchChanges` follows the feed from a cursor.

The host checks for external edits while it has live queries or a change-feed follower. The interval starts at 350 ms and adapts to scan time, up to 10 seconds. The SDK stops listening locally when a change watch is cancelled. Its protocol keeps that feed active until disconnect. A missing file gets the folder host's existing three-second grace period for saves by replacement. Use `await session.refresh()` for an immediate scan before a point read. Rescans preserve the last accepted catalog after an invalid external edit.

## Reading a saved view

Open a copy of [the Bases example](../examples/bases) in a session and use the SDK's view API. The collection must register the `base` extension and the `obsidian.base` contract.

```js
const captureTimezone = 'Australia/Melbourne';
const catalog = await client.listAppBasesViews({ captureTimezone, limit: 10 });
if (catalog.kind === 'refusal') throw Error(catalog.problem.message);
const {record, sourceRevision, ordinal} = catalog.views.find(v => v.name === 'Upcoming');
const result = await client.executeAppBases({
  record, sourceRevision, ordinal, captureTimezone,
  hints: new Map([['due', 'date']]), rowProperties: ['title'],
  window: { offset: 0, limit: 1 }
});
if (result.kind === 'refusal') throw Error(result.problem.message);
console.log(result.rows[0].path, result.summaries.get('hours'));
```

The first window contains `Tasks/travel.md`. Its summary covers all matched hours. A changed source revision requires rediscovery. The engine revalidates the source and rebuilds an evicted order at the same capture instant. The response uses typed cells for dates, numbers, nested values and unavailable file metadata.

## Holds and status

An outside editor and an API writer can leave different versions of one note. `client.listHolds()` and `client.onHolds` show the outside editor's file as `mine` and the accepted API version as `theirs`. The record also carries a hold reference. A missing outside file has reason `deleted_elsewhere`. An unreadable outside file has reason `read_only` and cannot be resolved. Repair the file and review it again.

With SDK 0.9.146 or later, pass the **whole hold** that the user saw. For example, in a writable session, keep both copies after review.

```js
const [shown] = await client.listHolds()
if (shown && await confirmBoth(shown)) {
  try {
    const write = await client.resolveHold(shown, 'keep_both')
    await write.published
  } catch (error) {
    if (error.reason !== 'hold_changed') throw error
    showChoices(await client.listHolds())
  }
}
```

The application supplies `confirmBoth` and `showChoices`. Other choices are `keep_mine`, `take_theirs`, `delete` and `use` with replacement text as a third argument. Treat `hold_changed` as a request for a fresh decision. If someone already resolved the hold the call fails with `not_found`.

Blood checks the current versions against the SDK's digest of the reviewed hold. It checks the file again during publication. A newer notification cannot approve an old decision. Changes to a different hold do not invalidate this one. The legacy ID-only request remains supported. It cannot tell two open dialogs apart, so prefer the object form.

The optional SQLite table `hold_versions` stores one fingerprint and counter per open hold. Both the native and Node folder hosts count distinct **observed** changes to the outside copy, including deletion and recreation. Thus if a scan sees A, B and then A, the first A is stale, even if a different host observed B. Changes that happen entirely between observations cannot be counted. Opening an older store starts counting at one. Releasing a hold clears its counter in the transaction that records the new identities and receipt. A single timestamp in `hold_clock` prevents reuse of a settled review time after a clock rollback, even when both documents repeat.

A rejected external catalog appears as a `read_only` incident in `getStatus` and `onStatus`. Repair it and refresh the folder to resume writes. Status updates follow observations. A status listener by itself does not schedule scans. The local journal finishes each request before confirming it, so there is no pending replication queue or replicated conflict log.

## Retries and recovery

Supply the **same mutation ID and operations** on retry. Keep the same timezone, validation and conflict options. Presentation options such as `include` and `wait` may differ. The host verifies the request digest and returns the original outcome even if a later edit has changed the document. Reusing an accepted key with different inputs returns `conflict/mutation_reused`. A preview does not reserve the ID. A planner rejection does. To correct a rejected edit, use a fresh mutation ID.

A well-formed request that reaches the planner can fail validation or a
revision guard. As in Connect, `await client.submit(ops)` still returns a
write handle. Inspect `write.receipt.state`, or await `write.confirmed`
or `write.published`. The latter two reject with the problem. The distinction
is visible in TaskNotes. If an unlisted status makes an edit invalid, the
app can explain the validation failure instead of asking the user to wait
for an unknown outcome. A failed dry run returns the same problem without
reserving the ID. A retry of a rejected mutation returns the same rejection,
even when the supplied operations have changed.

Read the records and effects of a successful `dryRun` from `write.receipt`.
The SDK labels this preview `pending` and omits the sequence, decision and
publication fields. Awaiting `write.confirmed` would wait for a commit
that the preview never makes.

The folder host gives each new plan a time at least one millisecond
after the previous one. An accepted write stores that time alongside the
receipt in the identity transaction. A restart or crash during publication
therefore preserves the last committed time even when the system clock has
gone backwards. Previews and rejections advance only the running process's
clock. Reading or retrying a receipt leaves the clock alone. A folder from
an older host starts with no saved time.

On Linux, `make sdk-receipt-parity` freezes only the test child process's
wall clock, compares lifecycle timestamps against Connect through rollback
and restart, and checks how a damaged clock is handled. The interrupt tests
check the durable counter after recovery by both native and Wasm hosts.

Malformed requests, permissions, unresolved holds, attachment inventory
checks and outside edits detected during publication are separate from
the planner's decision. Those can fail the call directly. Disk and
transport errors can occur after a commit. Check the receipt before
retrying when the outcome is uncertain.

The first enabled submit upgrades the side database to format 4 before staging files. Earlier binaries cannot open a format 4 folder. The existing Markdown and host lock formats are unchanged. The file journal carries a mutation UUID, request digest and result alongside the pending identity update. Both the native and Node/Wasm recovery paths commit the receipt in the transaction that installs the recovered identities. Deleting the side database destroys that retry protection and the stable IDs.

`receipt` and `awaitReceipt` return the compact result after reopening. The optional records are available only while cached on the original connection, up to 128 results or 4 MiB of encoded data. The receipt table keeps one compact row per accepted or rejected mutation. A rejection is a single SQLite insert. It stores the problem in the existing outcome column, with a checksum covering the mutation ID, request digest and encoded diagnostic. Reports larger than 256 KiB retain the code, reason and a short message. An older reader refuses an unfamiliar outcome. Recovery of file changes continues to accept only successful outcomes. The receipt table does not keep document snapshots. The separate accepted-view cache still holds current content for recovery.

## Measuring linked reads

`make sdk-stdio-bench BENCH_ARGS="1000 6"` opens one collection in six fresh processes. Set `MDBASE_COMPARE` to the absolute path of a second `mdbase-data` binary to alternate both orders. The test opens the same folder each time, reads the file metadata, then checks every link and returned row. Timings include framing, transfer and SDK decoding. Each warm figure is a median of seven requests.

On a 1,000-note folder with one linked image, borrowing the folder's name index reduced the median warm `get` with links from 15.46 ms to 0.70 ms. Reading the second 100-record page fell from 26.33 ms to 9.21 ms and resolving one link fell from 17.01 ms to 0.96 ms. All six pairs improved in each operation at one-minute load 25.57–25.76. The [measurements](measurements/attachment-linked.csv) compare two `--dev` binaries from the same SDK port. The earlier implementation rebuilt the record index on each call. These timings exclude folder open and first discovery, and do not measure the production Rust runtime.

In a separate [four-visit run](measurements/attachment-10k.csv) at load 12.99–13.47, the optimized native binary opened a folder with 10,000 linked notes. After file discovery it took a median 0.67 ms for a warm linked record read and 4.97 ms for the second 100-record page. The first sorted page took 19.70 ms.

### Time to the first SDK results

A [10,000-note task run](measurements/sdk-first-task.csv) used the migrated test vault. A real SDK process opened the folder, fetched task 1 by path and requested the first 25 open tasks ordered by title and path. The driver checked the first two pages against a separate full scan, each document revision against the original Markdown, and identity across sessions. A second [10,000-note run](measurements/sdk-first-linked.csv) used short notes sharing an image, requested that file first and projected links on 100 records per page.

Each row compares one worker with four in the same Blood 0.0.28 executable at `bd1e72a`. Each fixture had a warmup pair, then ten alternating pairs with one folder on tmpfs. All times are medians in ms, including the SDK and framing. Open includes process start and handshake. The first data call was `get` on the task run and `files.get` on the linked run. It pays for building the read index. The last column counts faster trips from startup through the first page.

| Fixture | Load | Open | First data call | From start through page | Warm next page | Faster trips |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Migrated tasks | 24.12–25.27 | 330 → 328 | 162 → 135 | 534 → 492 | 2.48 → 2.78 | 8/10 |
| Short linked notes | 25.08–25.64 | 274 → 285 | 48 → 50 | 350 → 360 | 4.81 → 5.05 | 5/10 |

Four workers improved the first task read in every pair. With short notes there was no consistent gain. An [earlier eight-pair run](measurements/sdk-first-linked-pilot.csv) also saw a slower median through the first page with four workers (303 → 320 ms). The default is serial. These measurements use a busy shared Linux host with 16 logical CPUs.

```sh
make sdk-stdio-bench BENCH_ARGS="vault 10 4"
make sdk-stdio-bench BENCH_ARGS="10000 10 4"
```

For a side-by-side test of the folder host and both Connect planners, see [SDK performance and correctness checks](folder-performance.md#one-sdk-client-across-four-processes). Each pair of hosts takes turns editing the same persistent folder.

## Checks

[Reader, Writer and Obsidian](clients.md) use production SDK 0.9.153 against the folder process. The tests include two vaults, offline conflicts, attachment recovery and a reproducible client-side retry bug.

`make sdk-stdio` uses the stock SDK from the pinned Editor distribution and a real subprocess. It also exercises the pinned Editor's production `NextEditorRecords` and `NativeNoteObservation` modules. They read and change a real temporary folder, including a three-page inventory, a rename with a backlink, an outside edit, an atomic batch, deletion and restoration, and a lost create reply followed by changes to the form. Only the lost reply is simulated after the file is already published.

`make sdk-receipt-parity` builds [a test-only stdio adapter](../scripts/reference-stdio.rs) around Connect's original `LocalReplica` and `Frames`, from the pinned checkout with no planner substitution. The [receipt suite](../test/sdk/receipts.mjs) sends the same invalid creates, edits, definition and stale batch to both engines. It checks problem categories and messages, recovery guidance, diagnostic details including schema locations, conflicting paths, revisions, preview behavior, retries with and without changed operations, and a fresh process. The adapter relies on an explicit `get_status` rescan barrier for outside writes. It serves one trusted local SDK and has no background watcher.

`make sdk-stdio-interrupt` also runs a test-only binary with crash injection. It kills a guarded rename, backlink repair and delete at 15 file and SQLite boundaries, then recovers through Blood and through the Node/Wasm folder host. Both runs check document bytes, UUIDs, receipt visibility and idempotent retry. Another 24 interruptions cover creating a definition with its first typed note and installing a pack with its lock. Another 52 kill the process while moving an image with link repair or replacing its non-UTF-8 bytes, then check both recovery hosts and repeat the original request. The grouped tests interrupt 17 stages on each host for two moves, one removal, a rewritten note and a new note. They also exercise six interrupted batches with damaged metadata or an intervening outside edit. Both recovery hosts check the ordered names and before/after hashes against the directory journal before repair. No crash controls are compiled into the release command.

The local server rejects unsupported operations and remote features. For local replicas, offline exchange, Yjs rooms and embedded application rehearsals see [the replica SDK host](sdk.md).
