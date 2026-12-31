# Offline peers

This is a local experiment with optimistic editing and a single ordered log. Two clients can edit the same collection while disconnected, exchange their queues, and see the same confirmed files and conflicts. The planner, queue, replay checks and state transitions live in [Blood](../src/replica_peer.blood). The [host](../lib/replica.mjs) carries pages between them. Each endpoint can use either build.

[Finite models](models.md#offline-exchange) check every reachable state for two concurrent offline creates, lost append replies and retried delivery, with a separate native and WASM client walk. Run `make models` to reproduce the checks.

[Use the native Blood client](native-peers.md) to create, query and sync SQLite peers without Node. You can alternate clients on the same database and import or export the browser's portable archives.

Use [SDK attachment exchange](sdk.md#exchange-bytes-between-independent-devices) to keep independent copies of file bytes alongside these metadata replicas. It is opt-in and only for trusted local peers.

## Two browser copies

Open `build/exchange.html` after `make playground`. [Creek survey](../examples/browser/exchange/README.md) runs two independently persisted WebAssembly peers plus a log. Download a JSON archive for any endpoint. [The standalone exchange command](exchange.md) can synchronize these archives without a JavaScript host. The native peer and log APIs can open it with `{backend:'native',archive:text}`. The [browser library](browser.md#saved-offline-peers) also works independently of this example.

## Two Markdown folders

[Native checkout commands](native-checkouts.md) cover the same operations in Blood with an ordinary shell. The formats and host lease are shared.

Use [the peer command](exchange.md#edit-the-same-notes-in-ordinary-folders) to join a portable log or keep two sets of notes in sync. `ReplicaFolder.inspect(engine,directory)` reads a saved checkout without recovery or an announcement to other hosts. It returns the archive, view and device and collection IDs. Interrupted writes can require a writable open first.

Run `make replica-demo` on Linux. The [example](../examples/replica.mjs) creates two disposable copies of a typed task, changes one in an ordinary editor, and renames the other through the API. It loses a reply after a successful append, closes all three databases, switches each client and the log to the other backend, and verifies the final note and its backlink.

For a local experiment create fresh directories `camp` and `office`. Put a few Markdown notes in `camp`. The second directory must be empty of managed files. Save this example inside the project and run it once.

```js
import {loadEngine} from 'mdbase-blood/node';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplicaLog} from 'mdbase-blood/replica-store';

const native=await loadEngine('native'), wasm=await loadEngine('wasm');
const collection='survey';
const camp=ReplicaFolder.create(native,'camp',{collection,device:'camp'});
let office,log;
try {
  const {initial}=camp;
  office=ReplicaFolder.create(wasm,'office',{collection,device:'office',initial});
  log=new StoredReplicaLog(native,'survey.sqlite',{collection,initial});
  // Make independent edits to either directory before the next exchange.
  await camp.sync(log);
  await office.sync(log);
  await camp.sync(log);
} finally {
  log?.close();
  office?.close();
  camp.close();
}
```

On subsequent runs use `ReplicaFolder.open(engine,directory)` for each folder and `new StoredReplicaLog(engine,'survey.sqlite',{collection})`. Each folder stores the peer and its saved file observation under `.mdbase/blood-replica/`. Keep that directory private. It contains the original documents, rejected work and earlier versions. Do not copy its contents into an active peer, move a registered directory or place the SQLite log inside a managed folder.

`capture()` commits outside changes to the offline queue. A new `submit(key,edits,options)` captures first, then plans an API edit and updates disk through the journal. Repeating your own mutation key looks up its receipt, including a rejection still held for review. Use a new key for a correction. `sync(log)` captures, exchanges and writes the resulting view. To query it, use `asCollection()`. A separate host cannot open the folder while the peer holds its lock. Close all handles when finished. Monitor disk changes yourself or explicitly call these methods. No watcher or server starts.

Use `folder.serialize()` for a portable archive. It includes only observed edits. Call `capture()` before exporting outside changes. For every received page the folder verifies both its confirmed and tentative state before advancing SQLite. This keeps an attachment descriptor, or a note path that is also a parent directory, from making the folder impossible to reopen. A previous valid page can still commit.

`StoredReplicaLog.open(engine,path)` opens an existing log and discovers its collection. `log.extend(text)` replays a full portable archive, checks the live log as a prefix and publishes all new entries in one SQLite transaction. A competing writer forces another prefix check. Only a verified continuation can succeed.

An attachment revision identifies one byte sequence. Every blob descriptor for it must declare the same size, even after a move, deletion or replacement. This applies across file IDs. A contradiction gives `inconsistent_size` on submission, while preparing a pending edit after a sync, or before publishing an incoming page or archive extension. `ReplicaLog.extensionLength(after)` checks this rule and the exact prefix before returning the number of entries to append. The host still checks the actual byte length and digest separately.

Older portable archives with a contradictory entry can still be opened and inspected. Their receipts and checksums keep their original meanings. A backup or repair that depends on the two descriptions refuses the inconsistent history. Keep the original archive and private objects when recovering documents. Submitting a correction at the end cannot remove an earlier entry from the history.

### Review and recovery

- If a file changes during readback, `dirty_checkout` preserves the outside edit. Call `sync` again after the editor has finished. The next capture uses the document actually seen before the outside edit as its base.
- `view().dirty` lists files that differ from the saved observation. A pending create that later fails leaves its original bytes in the folder. `view().held` lists requests whose rejection is awaiting review. Compare the written files with `view().confirmed.files` and save any desired copies. `acceptRemote([mutationId,...])` requires the exact held set and an unchanged folder before installing the log version. The rejected operations remain available in `view().rejections`. Submit a recovered draft with a new key and a free path.
- If `view().reviewable` is true, `view().record_holds` contains every saved draft that needs a choice. Pass a new mutation ID and one [decision per row](native-checkouts.md#resolve-an-offline-edit) to `resolveHolds`. For example, to keep all the reviewed copies use `folder.resolveHolds('answer-1', rows.map(({id,revision}) => ({id,revision,how:'keep_both'})))`. The result lists `written` paths and, if the resolution needs an edit, its pending `receipt`. Sync again to confirm. A restart can resume the same intent even if the first host exited between saving the local receipt and installing the files. After a lost reply, repeat `resolveHolds` with the same ID and choices in any order. An already saved answer returns `replayed: true`, an empty write list and the current receipt if there was an edit. The checkout reserves the ID even when accepting the logged version needs no edit. A conflicting use of the same ID fails with `mutation_reused`.
- Confirmed content conflicts are separate. Inspect `view().conflicts` to find the kept and lost versions. Use a corrective edit and a dismissal as described below.
- On restart the host resumes an interrupted capture by key. It recovers only a file journal with its own saved transaction ID and compares the files against both known snapshots. An unrecognized third version stops with `ambiguous_checkout`. Copy all versions to a safe place before investigating the [journal](recovery.md). A replaced database with an earlier generation or inconsistent log prefix cannot roll back the checkout.
- A file may replace a directory or be replaced by a directory of tracked children in one capture. The [directory journal](recovery.md#files-replacing-directories) preserves file modes on moves and refuses to remove unrelated contents. Both hosts need version 3 journal support to recover an interrupted layout change.
- Outside moves are matched by name, then a unique filesystem identity, then unique identical bytes. Several identical candidates do not form a match. A symlink replacing a note stops capture instead of transmitting a deletion.

### Photos in a Node checkout

For a shell walkthrough see [the Node peer commands](peer-cli-files.md). For the API, start with an ordinary Markdown folder and an empty destination. In the example above import `SQLiteFileStore` alongside `StoredReplicaLog`, enable `attachments:true` on both `ReplicaFolder.create` calls, and wrap the exchange in a file-store handle.

```js
const sharedFiles=new SQLiteFileStore('survey.files.sqlite');
try {
  const {initial}=camp;
  await camp.publishInitial(sharedFiles);
  log=new StoredReplicaLog(native,'survey.sqlite',{collection,initial});
  office=ReplicaFolder.create(wasm,'office',{collection,device:'office',initial,attachments:true});
  await office.sync(log,{sharedFiles});
  // Make edits on disk. Subsequent syncs can reopen all three databases.
  await camp.sync(log,{sharedFiles});
  await office.sync(log,{sharedFiles});
} finally {
  sharedFiles.close();
}
```

Run `publishInitial` on the origin **before** creating the log. Later, pass `sharedFiles` to every sync. The initial snapshot and log contain descriptors. The bytes live in a dedicated plaintext store. After a failed fetch, `view().missing` lists the paths waiting for data. Retry sync with the complete store to install the new snapshot. `attachment(revision)` retrieves a local copy, including a rejected draft. Resolve `file_holds` and `record_holds` together with `resolveHolds`. A [standalone checkout](native-checkouts.md#bring-photos-and-other-files) can continue an interrupted operation in this folder and vice versa.

`ReplicaFolder.inspect(engine,directory).view.missing_files` names missing paths, revisions and lengths without changing the folder. To restore a damaged or lost shared store with the original log, close the folder first and call the static repair method. The engine checks the device's confirmed prefix against the full history, including replaced and deleted objects.

```js
const paths = {log: 'log.sqlite', sharedFiles: 'files.sqlite'}
const check = ReplicaFolder.repair(engine, 'camp', paths)
if (!check.complete && check.recoverable.length) {
  const result = ReplicaFolder.repair(engine, 'camp', {...paths, apply: true})
  console.log(result.restored, result.unavailable)
}
```

Pass `create:true` only when the store is absent, also on the preview. See the [repair report](peer-cli-files.md#restore-lost-shared-bytes) and [bounded checks](repair-model.md).

### Folder scope

Use trusted local directories on Linux, dedicated to this experiment. The initial scan reads the directory host's selected UTF-8 sources, including Markdown, configuration, type and contract sources, JSON, Bases and configured record extensions. It skips hidden files, symlinks and dependency directories. Check the seed before sharing it. The folder host exchanges document edits against this initial catalog. It stops for an outside catalog or other tracked asset change. Keep those files fixed. Do not join arbitrary peers that change schema resources. Attachments require an explicit opt-in when creating each checkout. The mixed format adds up to 16,384 ordinary files with at most 64 MiB of content within the file count below. Avoid nested collections and hard links. Folder snapshots are capped at 16 MiB of selected sources and 50,000 files, with up to 1,000 document edits in a single scan. Serialized operations and accumulated history can reach the engine input limit earlier. Use small, disposable copies.

## Small example

Run `make all` and save this example as an ES module inside the project.

```js
import {loadEngine} from 'mdbase-blood/node';
import {Replica, ReplicaLog} from 'mdbase-blood/replica';

const collection='field notes';
const native=await loadEngine('native'), wasm=await loadEngine('wasm');
const log=new ReplicaLog(native,{collection});
const laptop=new Replica(native,{collection,device:'laptop'});
const phone=new Replica(wasm,{collection,device:'phone'});

laptop.submit('laptop-create',{op:'create',id:'walk',path:'Track.md',body:'Creek\n'});
await laptop.sync(log);
await phone.sync(log);

phone.submit('phone-save',{op:'update',id:'walk',patch:{status:'ready'}});
laptop.submit('laptop-rename',{op:'rename',id:'walk',from:'Track.md',to:'Creek.md',update_refs:true});
console.log(phone.view().pending_records);  // { walk: 'phone-save' }

const resumed=Replica.restore(native,phone.serialize());
await laptop.sync(log);
await resumed.sync(log);
await laptop.sync(log);
console.log(resumed.asCollection().read('Creek.md').frontmatter.status);
console.log(resumed.receipt('phone-save'));
```

Use a stable device name and a fresh mutation ID per logical request, unique across the collection. Keep the same ID when retrying. IDs in the examples are descriptive, and `crypto.randomUUID()` is a practical choice in an application. A repeated submission on its original device returns the stored receipt even with different arguments. Never reuse a key for a correction. Other devices can see a confirmed sequence number, while the detailed planner receipt stays with its writer.

Peers start with the same `collection` and the same optional `initial` [history seed](history.md). An empty seed is the default. Supply stable record IDs if files arrive in the seed. `submit(id,ops,options)` takes one [history operation](../lib/index.d.mts) or a batch. If generators need a clock and randomness, supply `clock_ms`, `timezone` and a 32-byte hex `seed`. These inputs travel with the edit. For rename link maintenance pass `update_refs:true`. Use `if_revision` for an exact compare-and-set, `require_live:true` to reject an update after a deletion, and `body_base` to merge against the SHA-256 revision of a Markdown body. The submitting peer captures known base text, including text it would otherwise evict before reconnecting.

## Resident peers

For a longer editing session, use a live Blood instance. Node uses a child process for `backend:'native'` and a WebAssembly instance for `backend:'wasm'`. A browser worker can obtain the same pair of functions from `await wasmReplicas(bytes)` in `mdbase-blood/replica-session`. That factory shares one module instance, with independent handles for each peer and log.

```js
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
const source={collection:'reports',initial:{files:{'Trip.md':'Hike\n'}}};
const log=await openReplicaLog({...source,backend:'native'});
let peer,restored;
try {
  peer=await openReplica({...source,device:'field',backend:'wasm'});
  await peer.submit('review-1',{op:'update',id:'Trip.md',patch:{reviewed:true}},
    {ifVersion:peer.version});
  console.log((await peer.query({where:'reviewed == true'})).paths);
  const archive=await peer.serialize();
  await peer.close();
  restored=await openReplica({archive,backend:'native'});
  await restored.sync(log);
  console.log(await restored.receipt('review-1'));
} finally {
  await restored?.close();
  await peer?.close();
  await log.close();
}
```

- Methods are asynchronous. `collection`, `device`, `head`, `pending` and `version` are local getters. Serialize commands for each peer or pass `ifVersion` to reject stale writes. Each changing command increments the session version exactly once. Reopening sets the session version to zero. The ordered log position `head.seq` survives reopens. Only reading back a verified log entry confirms an edit.
- `record(path)` returns a parsed note. `holder(id)`, `deleted(id)` and `lookup(path)` read original bytes or descriptors. Pass `{confirmed:true}` to these three methods for the confirmed prefix. `query`, `page`, `pages`, `executeBase` and `plan` see the pending overlay. Preview edits with `plan`. Apply changes through `submit`.
- `receipt(id)` uses an index. `view()` materializes both complete collections. `serialize()` exports the same archive as the synchronous client. The synchronous and resident endpoints can read each other's packets and archives. Keep original mutation keys for retries and a separate copy of the archive for restart. A session by itself provides no durability.
- The engine keeps one verified history and, when needed, one working copy. It lazily evaluates new queue entries at the current head. A successful delivery drops the speculative cache. Receipts and conflict dismissals become visible after the entire page verifies. A damaged page restores every changed record, path and retained body, and leaves the previous pending view available. Long queues and large collections can require substantial memory. For a disk-backed peer use the SQLite adapter below.

### Recovering an interrupted write

`await peer.receipt(id)` returns the decision. Use `await peer.witness(id)` when you also need to know which version was written. Its `records` hold identity, path, revision, fields, types and confirmed sequence for the explicitly targeted records that were live after this write. Deletions have no surviving record. A refusal or a deferred pending edit has no `records`. An unknown mutation fails with `not_found`.

For a confirmed write, Blood replays the prefix ending with that mutation if it has since been superseded. This can take time proportional to the length of that prefix. The archive stores no extra document copies. For a pending write the projection uses the current confirmed base and the queue through the requested edit. This projection can still change. A client fetching source with a separate read must compare the revision before displaying it as the saved document.

## Keeping the queue on disk

On Node, replace the constructors with these equivalents in a private directory outside your collection.

```js
import {StoredReplica, StoredReplicaLog} from 'mdbase-blood/replica-store';

const log=new StoredReplicaLog(native,'order.db',{collection});
const laptop=new StoredReplica(native,'laptop.db',{collection,device:'laptop'});
const phone=new StoredReplica(wasm,'phone.db',{collection,device:'phone'});
```

Reuse each file with the same options to reopen it. To resume on another backend, close the old handle and pass the other engine. Close the log and both peers in `finally`, or use `using` in TypeScript. All methods except `sync` are synchronous. Each device needs its own file, even if several processes edit the same device's queue. Keep all database files on local storage suitable for SQLite locking. A shared log can be accessed by multiple processes on that machine.

The database has one immutable seed, one row per confirmed entry and a generation counter next to the pending queue. The store reads a consistent snapshot, plans outside the lock and checks the generation and checksum in a write transaction. A stale plan is retried against the new snapshot. New entries, acknowledgments and rejections become visible together. Reopening verifies the seed, every ordered decision, head and archive checksum. The database stores all text in plaintext and keeps confirmed entries indefinitely. It is separate from Connect's stores and from the local folder cache.

## Observing progress

- `view().confirmed` is the last verified state. `view().visible` includes the optimistic queue. `asCollection()` returns an independent queryable copy of that visible snapshot. Submit changes back through the peer.
- `pending_records` identifies records affected by the queue. `deferred` lists the queued requests that currently fail on top of the confirmed state. A failed batch leaves no partial records. A later independent edit can still appear.
- `receipt(id)` returns `undefined` for an unknown ID. A known request is pending, rejected with a problem, or confirmed at one sequence. A rejection stays local. Once a previously queued mutation is refused, `view().rejections[id].request` recovers the exact submitted operations, including overwritten text. The shared log never receives that copy. A confirmed edit may itself have a `conflicted` status.
- `view().conflicts` retains the base, kept and lost sides. To resolve, submit a corrective edit together with `{op:'conflict_dismiss',mutation:originalMutation,id:recordId}`. The original receipt still documents what happened. A conflict can also be dismissed without a corrective edit.

## What crosses the boundary

`sync` pulls entries after the peer's exact head, prepares an ordered proposal, asks the log to append it and reads the result back. `limit` controls the page size from 1 through 64. The default cap of 128 rounds keeps a busy log from running the client indefinitely. A round limit or transport error can occur after durable progress. Resume by syncing the same peer again. A transport only needs `read(after,{limit})` and `append(packet)`. Both can be asynchronous. Call sync in series on each peer.

A packet binds the collection and starting head. An entry binds the previous head, originating request, writer's observed head and digest of the planned result. The log and receiving peers each rerun the planner. A changed previous head, gap, incompatible initial snapshot, wrong outcome or duplicate mutation in a different entry aborts the page. An identical already received prefix is safe to deliver again. When two writers race, the losing append returns `head_moved`. Its writer pulls and replans.

The log's acknowledgment alone never removes a pending request. Only reading back the same request in the ordered history does that. When a tentative prefix succeeds, any subsequent rejection waits until that prefix has been confirmed. This prevents a rejection based on another writer losing a race that it actually won.

## Scope

Use this exchange among trusted local processes with small histories. The JSON format belongs to this experiment. It is independent of Connect's network protocol, production stores and identity system. Checksums identify inconsistent bytes or different planning results. They cannot establish who wrote an edit or prevent an authoritative log from serving different histories to disconnected participants. Store the files and archives as sensitive plaintext. Ordinary file descriptors carry metadata only. No attachment transport runs here.

Old page and archive entries with [link edits](files.md#link-spelling-on-moves) are accepted only if replaying one complete planner decision reproduces the original result digest and the full entry checks out. This includes the earlier spelling rules. A new proposal always has to match the current planner. Reading old entries never rewrites them. Upgrade all peers before issuing new renames, since older builds can reject a new spelling on replay.

The self-contained archive stores the seed, ordered requests, pending queue and local rejection receipts. Opening it rebuilds confirmed state from the start and verifies each entry. The synchronous archive client and SQLite host repeat that step for planner calls. A resident session reuses its verified prefix between calls. Use the indexed or resident collection APIs for large query workloads. There is no history pruning, cross-device authentication, background retry service or client for a hosted collection.

## Measurements

Run `node scripts/bench-replicas.mjs --edits 64 --files 32 --batch 16 --backend wasm`. Both peers and the log start with the same note set. The benchmark checks resulting Markdown, receipt sequences, the exact exported archives and successful verification through the portable engine. It measures elapsed milliseconds and excludes cold open, final snapshot and independent verification from the edit loop. The first mode replays the archive on every call. The second keeps a live session. Each mode receives the same 64 updates and syncs every 16 writes.

One Linux run under load on 30 December 2026 took 1,612 ms for the portable WASM loop and 134 ms with a resident session. Median submit was 17.66 ms and 0.22 ms respectively. The last receipt lookup took 15.24 ms and 0.12 ms. Opening the resident endpoints took 101 ms and exporting both archives took 11 ms.

A separate `--resident --edits 1024 --files 100 --batch 32` run took 737 ms in native Blood and 889 ms in WASM. The last lookup took 0.57 and 0.10 ms. Both peers exported the same 519,342-byte archive. These are single runs on a shared machine. They exclude SQLite, browser storage and the filesystem.

The longer run (`--resident --files 100 --edits 8192 --batch 64`) produced byte-identical 4,145,608-byte peer archives across the two targets. Another test used 10,000 notes and 512 edits, again with 64 writes per exchange. Before skipping unnecessary validation snapshots, median submission took 3.00 ms native and 4.96 ms in WASM. In the first run with that change it took 0.20 and 0.21 ms. The 512 edits and eight exchanges together took 274 ms native and 389 ms in WASM. The final head hashes agreed before and after. These measurements are for updates to a numeric property with no uniqueness constraint. They exclude open, export, verification and disk operations. A change to a unique value can still require a collection scan.

## Evidence

`make host` includes mixed native/WASM [exchange tests](../test/replica.test.mjs). They cover torn deliveries, retries against a later head, losing a race, stale guards, dependent queues, competing versions, body retention and conflicts across restarts. Blood unit tests also replace a decision and recompute its outer checksum to check that the independent replay rejects it.

[Folder tests](../test/replica-folder.test.mjs) exercise plain editors, a two-device rename and merge, collision recovery, a concurrent outside write and stale database refusal. The [folder interruption suite](../test/replica-folder-interrupt.mjs) issues 47 process kills, including a second kill during recovery and a damaged intermediate state with unrelated new bytes.

`make replica-interrupt` kills actual SQLite writers at 50 transaction boundaries spanning database creation, submission, append, readback and rejection. It reopens the interrupted files using the other backend, retries the request and checks for missing or duplicated effects. `make replica-race` races four separate processes on one log and another shared offline queue.

`make replica-oracle` builds [a reference driver](../scripts/oracle-replica.rs) against the pinned Connect checkout. It uses the real Rust replica and core planner with in-memory storage, a simulated ordered service and a plaintext test sealer. `make replica-reference` checks convergence and the upstream deletion fixture. `make replica-parity` compares the synchronous and resident clients on both builds against that driver. The [cases](../scripts/replica-cases.mjs) include all pairs of 16 edit types, the six arrival orders of three writers, disconnection, restarts, duplicate IDs and rejected batches. All 290 scenarios and 2,192 observations per client and target agreed in the recorded run. The extra 15 histories switch the engine while a device still has pending work. They cover all six arrival orders for a rename and two field edits, an append with a lost reply followed by a notification or a disconnect, a rejected rename, disabled link updates and a dependent queue. Each of the 12 ordered pairs of clients also agreed on 180 observations over 41 reopens. The [Connect fixture](connect-planner.md) uses the same steps to switch planners behind Rust’s own replica.

The comparison translates fixture IDs and removes the Rust bootstrap sequence offset. It compares bytes, confirmation sequence, pending state, rejection codes and reasons, planner status, receipt conflict counts and open conflict counts at scripted reads. The fixture has no local disk holds and leaves per-record unresolved counts unset. The separate cross-build tests inspect actual conflict sides. This is a behavioral comparison, with no assertion that the envelopes or the real network interoperate.
