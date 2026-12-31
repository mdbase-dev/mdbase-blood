# Using the mdbase SDK with Blood

The optional [connector](../lib/sdk.mjs) lets an application use the public `@mdbase-dev/sdk/thin-client` against a local Blood device. The SDK supplies the real client, request codecs, write tracker, live query and reconnect logic. Blood loads the catalog, resolves paths, projects contract fields, validates, plans edits, merges offline work and replays receipts. The host is an in-process adapter for **trusted local clients**.

## Run the example

From a built checkout with Node.js 22.18 or later and a copy of mdbase-connect, run the following.

```sh
CONNECT=../mdbase-connect make sdk-demo
CONNECT=../mdbase-connect make sdk-tests
```

[The demo](../test/sdk/demo.mjs) opens two ordinary folders with a shared local SQLite log. It saves a property offline, closes the device and log, and accepts a separate text edit on the second device. On reopening with a different engine, a new SDK client finds the queued operation, watches its confirmation, previews a rename, and verifies that both folders contain identical documents and updated links. It runs in both directions and removes its temporary folders.

The test harness reads the named Connect commit with `git archive` and `git show`. It checks the SHA-256 of the SDK archive vendored by Editor and uses an isolated npm lockfile with install scripts disabled. The first installation needs registry access or a populated npm cache. No checkout, SDK archive, credentials or application source is bundled into the engine package. The reference checkout is read-only. `MDBASE_SDK_BACKENDS=wasm` or `native` selects one engine.

## Use an existing application

Supply the SDK module from the application. The engine never imports a second copy. This example assumes the caller has installed the matching production SDK and the local mdbase-blood package.

```js
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {loadEngine} from 'mdbase-blood/node';
import {Replica, ReplicaLog} from 'mdbase-blood/replica';
import {openSdkHost} from 'mdbase-blood/sdk';

const engine = await loadEngine('wasm');
const source = {collection:'books', initial:{files:{'A.md':'---\ndone: false\n---\nRead me.\n'}}};
const log = new ReplicaLog(engine, source);
const peer = new Replica(engine, {...source, device:'desk'});
const host = await openSdkHost(sdk, engine, peer, {log, online:false});
const client = await sdk.connect({connector:host, app:{name:'Shelf', version:'1'}, reconnect:false});
try {
  const a = await client.get({path:'A.md'}, {include:{document:true}});
  const write = await client.update(a, {patch:{done:true}});
  console.log(write.state, (await client.pendingWrites()).length);
  await host.sync();
  console.log((await write.confirmed).seq);
} finally {
  await client.close();
  await host.close();
}
```

For a browser, replace the Node loader with `await wasmEngine(bytes)` from `mdbase-blood`. Use a saved or folder-backed device for persistence. A `Replica` and `ReplicaLog` alone are in memory. The caller owns the device and log and closes them after the host.

## Reading larger collections

Use `openReplica` from `mdbase-blood/node` or a device returned by `openBrowserReplicas` for repeated reads. The connector submits the request to Blood's open index with the device version observed when reading the snapshot. A concurrent change falls back to the captured files for that request. The SDK receives the earlier content, identity and pending status together. Call `host.refresh()` after changing the peer outside the connector. An older page cursor then asks the client to restart.

`make sdk-bench BENCH_ARGS="10000 25"` compares this path to a snapshot-only host over the same device. It checks 20 pages of 500 linked notes, compares the IDs, paths and revisions of all 10,000 rows, checks a body search with 527 matches and reads 25 complete documents. Set `MDBASE_SDK_INDEX_ONLY=1` to skip the slower comparison.

One run on a busy shared Linux machine gave these times in milliseconds. Timings include the SDK request and reply. Connection setup and opening the device are measured separately by the script. The first page includes initial query work. These observations illustrate where the index helps and do not set a performance threshold.

| Engine and read path | First 500 | All pages | Search | Median document |
| --- | ---: | ---: | ---: | ---: |
| Wasm, open index | 216 | 1,140 | 157 | 0.22 |
| Wasm, snapshot | 185 | 3,962 | 481 | 100.40 |
| Native, open index | 88 | 1,384 | 102 | 0.29 |
| Native, snapshot | 171 | 3,624 | 460 | 96.02 |

## Behavior

- `host.client(options)` is a convenience for `sdk.connect`. It supplies the connector, an app label and a default of no reconnect. `host.disconnect()` closes open ports and permits a fresh handshake. `host.close()` stops accepting work.
- `host.goOffline()` suspends automatic exchange. The local queue remains usable. With a log, `host.sync()` explicitly exchanges and resumes automatic sync. An exchange failure leaves `lastSyncError` and turns automatic exchange off. A lost append reply does not prove rejection.
- Use `await host.refresh()` after the owner changes a device outside this host. A folder owner should first call `capture()` to queue outside files. There is no filesystem watcher or background network poll. Keep a single owner for a device. A separate device can independently append to the same log.
- Query pages use Blood keysets. A changed snapshot can refuse a continuation. Live queries publish record diffs. The change feed holds up to 8,192 changes and 1,024 batches in memory. Old cursors request a reset. A new host starts a new feed. Refresh full inventories when their cursor resets.
- UUID identifiers survive renames. Non-UUID local identities receive deterministic, collection-scoped UUIDs. Collisions fail. Confirmation metadata is recovered by [replaying the acknowledged write](replica.md#recovering-an-interrupted-write). Read the document again and compare revisions before using newer source as the bytes for an earlier receipt.
- A contract write is mapped by Blood into ordinary edits. A nested replacement retains unmapped siblings and carries the observed base. A contract page filters projected fields and can return an empty page with a continuation. Continue until the cursor is absent.
- Local data operations include get, query, validation, links, rename and deletion previews, contract selection and write mapping, type creation, definition resources, atomic record edits, subscriptions, pending write recovery and conflict resolution. Type and field hints come from the accepted catalog.

## Review and install a type pack

The SDK calls `plan_type_pack_v1` twice. The first pass evaluates the provision against the visible files. It identifies managed types, seed files, conflicts, the lock change and an assessment digest. Application asks for the writes that match that digest. A changed assessment, stale adoption revision or forbidden downgrade stops the write. The SDK submits guarded writes together, including a guard on a previously unmanaged file whose bytes already matched the provision. The lock cannot silently take ownership of a different revision.

```js
const options = {installedBy:'dev.example.books'};
const plan = await client.typePacks.plan(provision, options);
if (plan.canApply) {
  const result = await client.typePacks.apply(plan, {wait:'confirmed'});
  console.log(result.outcome);
}
```

See the [SDK tests](../test/sdk/client.mjs) for a complete provision, an offline seed installation, an explicit adoption after review, target overrides and upgrade checks. Review the existing text before supplying its digest in `adopt`. When offline, request a local write and keep its confirmation promise for later. The [engine-level guide](packs.md) covers direct use without the SDK.

## Saved Bases views

With a client from `host.client()`, use the SDK's public app-facing methods. Read a definition by its discovery identity and execute the revision that was reviewed.

```js
const captureTimezone = 'Australia/Melbourne'
const found = await client.listAppBasesViews({captureTimezone, limit: 10, reportUnreadable: true})
if (found.kind === 'success' && found.views.length) {
  const {record, sourceRevision, ordinal} = found.views[0]
  const key = {record, sourceRevision, ordinal, captureTimezone}
  const definition = await client.readAppBasesViewSource(key)
  if (definition.kind === 'success') {
    for await (const page of client.executeAppBasesPages({...key, hints: new Map()})) {
      if (page.kind !== 'success') throw new Error(page.problem.code)
      console.log(page.rows)
    }
  }
}
```

See [the runnable discovery and execution example](../test/sdk/bases.mjs) for the pinned source, selected columns, date hints, group summaries and windows. Blood computes the view. The adapter translates typed values, errors, links, dates and group positions to the SDK wire representation. Discovery continuations belong to the current session and snapshot. If the collection changes between pages, restart discovery. Refresh a stale source before retrying execution.

### Page a large collection

`make sdk-views-bench BENCH_ARGS="10000 250 48"` builds a temporary field survey in memory and drives it through the SDK. The first argument is the task count, the second is the page size and the third is the number of saved views. The [runner](../test/sdk/views-bench.mjs) checks discovery, unique paths, complete title order, date displays and numeric priorities on every page. It also checks how often the connector scans the catalog and sends the full identity order.

The app discovery scan borrows parsed source fields from the local session. It enforces per-record limits plus the existing windowed collection budget. Each continuation uses the same captured clock and sorted descriptors until the view changes or the session moves to another snapshot.

To break sorting ties, the connector sends paths in SDK record ID order with the first window. Blood validates that inventory and keeps its digest with the saved order. Later pages may present the digest within the same snapshot. A miss causes the connector to resubmit the full inventory at the same instant. A changed revision, missing path or expired discovery cursor still fails. The cache holds just one order per engine session. A different view, a clock-dependent expression or a summary can require a new scan.

## Live editing on one device

Pass `{log,rooms:true}` when opening a host. Clients that negotiate `room-v1` and `presence-v1` can join the same note on this connector. Use the SDK's room client and its matching Yjs dependency. The SDK merges the live text. The [local relay](../lib/sdk/rooms.mjs) carries binary frames between members, identifies sessions separately, excludes each session from its own presence listing and removes it on disconnect. It advertises a local link only. Keep participants in one process with the same trusted owner.

The starting text comes from the **confirmed** document. An offline flush can produce a pending edit while the log still holds the old source. Once Blood accepts the checkpoint the host sends the confirmed entry to the room. Reopening reads the durable Markdown. Typing between checkpoints, cursors and membership are ephemeral. A connector permits 16 active rooms and up to 16 members per room. Live frames are limited to 12 KiB, presence data to 4 KiB per update and a checkpoint to a 1 MiB budget for source, changes and metadata. Close each room and client before closing its host.

```js
import {joinRoom} from '@mdbase-dev/sdk/room';
const room = await joinRoom(client, recordId);
room.listen({changed() {}, ended(unsaved) { /* recover a draft if needed */ }});
// After room.status becomes "live", integrations can bind to room.text.
await room.flush();
await room.close();
```

## Review an offline draft

When a [folder peer](native-checkouts.md#resolve-an-offline-edit) keeps a rejected edit, `client.listHolds()`, `client.onHolds()` and the record state expose the captured draft. For one ordinary note, pass the **whole hold** that the user saw to `resolveHold`. The client includes a digest of that version. For example, after reviewing `mine` and `theirs` and choosing to retain both copies, run the following.

```js
const [shown] = await client.listHolds();
const answer = await client.resolveHold(shown, 'keep_both');
await host.sync(); // a local log is attached, automatic exchange is off
await answer.confirmed;
```

The other choices are `keep_mine`, `take_theirs`, `delete` and `use` with a third argument containing the merged Markdown. Passing only the hold ID omits the SDK’s version check. A stale answer gets `hold_changed` or `not_found`. If another save reaches the log after local submission, check `confirmed` and read the holds again. The rejected replacement can itself need review.

When a call loses its reply, resend the **whole original hold**, the same choice and the same merged text if any. A folder peer matches the exact SDK request and returns the latest receipt, even after reopening with another engine. A previously accepted `take_theirs` can return confirmation without a new mutation. A bare ID carries no reviewed version and cannot replay an earlier answer. The SDK has a fixed list of hold reasons. A new draft left unlogged by a refused batch appears as `conflict` with no `theirs` in the SDK. The checkout exposes the more precise `not_logged`.

The SDK answers one question at a time. For several notes, a move or a removal, review the [complete set in the checkout](replica.md#review-and-recovery) and call `await host.refresh()` afterwards. An incomplete decision leaves the saved files in place. This connector works on the caller's local replica and log.

## Files and offline bytes

Provide a separate content store to `openSdkHost` for attachments. All three options have the same three methods, `put`, `get` and `has`.

- `new MemoryFileStore()` from `mdbase-blood/sdk` keeps bytes until the store is discarded.
- `new SQLiteFileStore('attachments.sqlite')` from `mdbase-blood/replica-store` opens a dedicated SQLite database. Use a different file from the peer and log.
- `await openBrowserFiles({database:'notes'})` from `mdbase-blood/browser` opens a dedicated IndexedDB namespace. Close persistent stores after the host.

```js
const host = await openSdkHost(sdk, engine, peer, {log, files});
const client = await host.client();
const upload = await client.files.upload('maps/legend.txt', new TextEncoder().encode('Red = closed'));
await upload.confirmed;
const map = await client.files.get(upload.fileId);
const bytes = await client.files.download(map);
await (await client.files.move(map, 'maps/key.txt', {updateRefs:true})).confirmed;
```

The connector stores and verifies bytes before admitting a file descriptor. Blood validates the path, inclusion policy, namespace, replacement revision, link rewrites and deletion. It also derives media classes, extension types and sorted pages. A move preserves identity across replicas. The transport accepts uploads and downloads up to 64 MiB, uses Connect's 1 MiB upload fragments, handles chunk retries, checks the full digest before returning ranges, and bounds unacknowledged data. A retry with the original mutation ID, file, path and bytes recovers the same identity.

The log contains descriptors. A peer with only metadata reports `remote` and refuses downloads until the object is copied into its store. Two local clients may use the same store, or use the transfer option below. All three stores contain **plaintext**. Keep a separate store per collection, protect it as you would the original files and retain it with your backups. Stores are append-only, including old versions and objects left by failed submissions. There is no garbage collector, access control, encrypted transfer or Internet fetch. The ordinary Markdown checkout API still refuses file operations. Use standalone, stored or browser replicas for mixed content.

### Exchange bytes between independent devices

Supply `sharedFiles` alongside the shared `log`. Give each peer a separate `files` store. The three stores can use different implementations. The example assumes two open replicas with the same initial collection and different device IDs. It leaves lifecycle management of all stores and endpoints to the caller.

```js
const sharedFiles = new SQLiteFileStore('history-attachments.sqlite');
const deskFiles = new SQLiteFileStore('desk-attachments.sqlite');
const fieldFiles = new SQLiteFileStore('field-attachments.sqlite');
const field = await openSdkHost(sdk, engine, a,
  {log, files:fieldFiles, sharedFiles, online:false});
const desk = await openSdkHost(sdk, engine, b,
  {log, files:deskFiles, sharedFiles, online:false});
const sender = await field.client();
const reader = await desk.client();
const ticket = await sender.files.upload('maps/river.bin', new Uint8Array([0, 255]));
await field.sync();
await ticket.confirmed;
const report = await desk.sync();
await desk.goOffline();
const bytes = await reader.files.download(ticket.fileId);
// report.files.fetched is {count:1, bytes:2}. Both local copies now work offline.
```

- A successful local upload queues a descriptor only after storing and checking its bytes. When offline, the host never contacts `sharedFiles`. Explicit `host.sync()` attempts to reconnect. Online submissions also schedule exchange.
- Before appending metadata, [Blood](../src/replica_backup.blood) lists the content introduced by the local proposal. [The host](../lib/sdk/shared-files.mjs) checks length and SHA-256, copies missing objects one at a time and verifies the destination. An already published object is checked before reuse. If a reply is lost, the next sync reads the log before proposing again. A failed or superseded proposal can leave unreferenced bytes.
- The receiver replays the log first, then fetches only **live, confirmed** objects. Identical bytes at several paths transfer once. A prior version, a rejected draft, a deletion or a hash in frontmatter never asks a peer to publish private bytes. Incoming metadata cannot request an upload. Reads of existing immutable content are checked on first sync and downloads are verified again. Each later sync checks local presence.
- If an upload fails, sync still tries to fetch already confirmed files before returning the original error. The upload stays pending. Cancellation stops both directions. See the [transfer model](transfer-model.md).
- If a fetch fails after metadata commits, the SDK can still report a confirmed write. The host goes offline and records `lastSyncError`. A missing file stays `remote`. Restore access to the bytes and retry `host.sync()`. This works even with no new entries. `file_missing` and `file_mismatch` distinguish absent bytes and invalid contents. Stores can throw their own I/O errors. Never replace existing immutable objects on a mismatch.
- `report.files.published` and `report.files.fetched` count successful put operations and bytes during this call. It may take zero puts to confirm an edit. Aborted work can leave an immutable object behind for the next run. With `sharedFiles` omitted, `report.files` is absent.
- Only local plaintext `blob` descriptors are accepted. Limit each inventory to 16,384 distinct revisions of at most 64 MiB each. Preload the shared store for existing data, for example using `backup.restoreFiles(sharedFiles)` from [a full backup](backup.md). There is **no automatic upload of older material**. Pack full backups from the log and shared store, since a device may have skipped old versions.

[Standalone Blood peers](native-peers.md#share-attachment-bytes) can take over the same log, queue and file stores without conversion.

Run `make sdk-client sdk-file-interrupt editor-storage`. The [forced interruption test](../test/sdk/file-interrupt.mjs) kills the process before and after each of seven durable steps in all six directions among native Node, Wasm and the standalone Blood client. The [IndexedDB scenario](../test/editor/shared-files.mjs) uses three databases, a 2 MiB file, connection loss, offline reading, replacement, move, backlink updates and historical backup. To repeat in a disposable Chrome profile after `make editor-storage`, set `CDP` and `MDBASE_IDB_DISPOSABLE=1`, then run `node scripts/test-file-browser.mjs`. Set `PLAYWRIGHT_PATH` if Playwright is installed elsewhere. Each phase gets a new page and all requests are intercepted.

## Evidence and limits

`make sdk-client` checks TypeScript declarations against the actual SDK and runs tests with in-memory, process and Wasm devices. `make sdk-editor` runs the original Editor `next-editor-records` and `native-note-observation` suites with the production SDK 0.9.146 from Connect `70fda8eee7410ae80b5790860febbe2b2e58edc8`. Only the testing helper import is redirected. The [fixture](../test/sdk/editor-fixture.mjs) seeds and edits a real Blood replica. One held-record condition is simulated at the SDK read boundary. These are application module tests. See [offline Editor](offline-editor.md) for the broader UI and application storage checks.

This is a local connector with a fixed editor grant. Do not expose it to other users, untrusted frames or a network. It provides no identity, grant enforcement, private collection protocol, remote publication, hosted attachment service, cross-host live rooms or remote hold resolution. Unsupported methods fail. The local exchange archive and the production Connect store have different formats. Keep the original collection and a backup when experimenting.
