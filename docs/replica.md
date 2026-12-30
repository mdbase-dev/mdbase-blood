# Offline peers

This is a local experiment with optimistic editing and a single ordered log. Two clients can edit the same collection while disconnected, exchange their queues, and see the same confirmed files and conflicts. The planner, queue, replay checks and state transitions live in [Blood](../src/replica_peer.blood). The [host](../lib/replica.mjs) carries pages between them. Each endpoint can use either build.

[Finite models](models.md#offline-exchange) check every reachable state for two concurrent offline creates, lost append replies and retried delivery, with a separate native and WASM client walk. Run `make models` to reproduce the checks.

## Two Markdown folders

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

`capture()` commits outside changes to the offline queue. `submit(key,edits,options)` captures first, then plans an API edit and updates disk through the journal. `sync(log)` captures, exchanges and writes the resulting view. To query it, use `asCollection()`. A separate host cannot open the folder while the peer holds its lock. Close all handles when finished. Monitor disk changes yourself or explicitly call these methods. No watcher or server starts.

### Review and recovery

- If a file changes during readback, `dirty_checkout` preserves the outside edit. Call `sync` again after the editor has finished. The next capture uses the document actually seen before the outside edit as its base.
- `view().dirty` lists files that differ from the saved observation. A pending create that later fails leaves its original bytes in the folder. `view().held` lists requests whose rejection is awaiting review. Compare the written files with `view().confirmed.files` and save any desired copies. `acceptRemote([mutationId,...])` requires the exact held set and an unchanged folder before installing the log version. The rejected operations remain available in `view().rejections`. Submit a recovered draft with a new key and a free path.
- Confirmed content conflicts are separate. Inspect `view().conflicts` to find the kept and lost versions. Use a corrective edit and a dismissal as described below.
- On restart the host resumes an interrupted capture by key. It recovers only a file journal with its own saved transaction ID and compares the files against both known snapshots. An unrecognized third version stops with `ambiguous_checkout`. Copy all versions to a safe place before investigating the [journal](recovery.md). A replaced database with an earlier generation or inconsistent log prefix cannot roll back the checkout.
- Outside moves are matched by name, then a unique filesystem identity, then unique identical bytes. Several identical candidates do not form a match. A symlink replacing a note stops capture instead of transmitting a deletion.

### Folder scope

Use trusted local directories on Linux, dedicated to this experiment. The initial scan reads the directory host's selected UTF-8 sources, including Markdown, configuration, type and contract sources, JSON, Bases and configured record extensions. It skips hidden files, symlinks and dependency directories. Check the seed before sharing it. The folder host exchanges document edits against this initial catalog. It stops for an outside catalog or other tracked asset change. Keep those files fixed. Do not join arbitrary peers that change schema resources or send file descriptors. Binary attachments, nested collections and non-record file sync are outside this adapter. Folder snapshots are capped at 16 MiB of selected sources and 50,000 files, with up to 1,000 document edits in a single scan. Serialized operations and accumulated history can reach the engine input limit earlier. Use small, disposable copies.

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

The self-contained archive stores the seed, ordered requests, pending queue and local rejection receipts. Opening it rebuilds confirmed state from the start and verifies each entry. The simple host repeats that step on every call. Use the indexed or resident collection APIs for large query workloads. There is no history pruning, cross-device authentication, background retry service or client for a hosted collection.

## Evidence

`make host` includes mixed native/WASM [exchange tests](../test/replica.test.mjs). They cover torn deliveries, retries against a later head, losing a race, stale guards, dependent queues, competing versions, body retention and conflicts across restarts. Blood unit tests also replace a decision and recompute its outer checksum to check that the independent replay rejects it.

[Folder tests](../test/replica-folder.test.mjs) exercise plain editors, a two-device rename and merge, collision recovery, a concurrent outside write and stale database refusal. The [folder interruption suite](../test/replica-folder-interrupt.mjs) issues 47 process kills, including a second kill during recovery and a damaged intermediate state with unrelated new bytes.

`make replica-interrupt` kills actual SQLite writers at 50 transaction boundaries spanning database creation, submission, append, readback and rejection. It reopens the interrupted files using the other backend, retries the request and checks for missing or duplicated effects. `make replica-race` races four separate processes on one log and another shared offline queue.

`make replica-oracle` builds [a reference driver](../scripts/oracle-replica.rs) against the pinned Connect checkout. It uses the real Rust replica and core planner with in-memory storage, a simulated ordered service and a plaintext test sealer. `make replica-reference` checks convergence and the upstream deletion fixture. `make replica-parity` compares both builds against that driver. The [cases](../scripts/replica-cases.mjs) include all pairs of 16 edit types, the six arrival orders of three writers, disconnection, restarts, duplicate IDs and rejected batches. All 275 scenarios and 2,012 observations per target agreed in the recorded run.

The comparison translates fixture IDs and removes the Rust bootstrap sequence offset. It compares bytes, confirmation sequence, pending state, rejection codes and reasons, planner status, receipt conflict counts and open conflict counts at scripted reads. The fixture has no local disk holds and leaves per-record unresolved counts unset. The separate cross-build tests inspect actual conflict sides. This is a behavioral comparison, with no assertion that the envelopes or the real network interoperate.
