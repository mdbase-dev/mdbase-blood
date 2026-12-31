# Durable offline peers in Blood

Keep a private queue on each device and one ordered log. `make native-library` builds the Linux program and `make library-package` prepares a Blood dependency. Both use system SQLite. The [Node store](../lib/replica-store.mjs) can open these files using the native or WebAssembly engine. Use small, trusted local copies. Each database contains plaintext documents, previous versions and possibly rejected edits.

To work directly on Markdown files, [join or create a checkout](native-checkouts.md) on the same log.

## Run two devices

Use a fresh directory outside any hosted collection. These commands simulate separate devices on one machine. Only the log has to be reachable at synchronization time.

```sh
make native-library
field_peer() { build/mdbase-local peer "$@"; }
field_peer init field/log.db '{"collection":"creek"}' --apply
field_peer join field/camp.db '{"log":"field/log.db","device":"camp"}' --apply
field_peer join field/desk.db '{"log":"field/log.db","device":"desk"}' --apply

field_peer submit field/camp.db --apply - <<'JSON'
{"id":"camp-1","mutation":{"ops":[
  {"op":"create","id":"walk","path":"Walk.md","frontmatter":{"n":2},"body":"Cloudy\n"},
  {"op":"create","id":"trip","path":"Trip.md","body":"See [[Walk]].\n"}
]}}
JSON

field_peer query field/camp.db '{"where":"n > 1","select":["n"]}'
field_peer status field/camp.db
field_peer sync field/camp.db '{"log":"field/log.db","limit":1}' --apply
field_peer sync field/desk.db '{"log":"field/log.db"}' --apply

field_peer submit field/desk.db --apply - <<'JSON'
{"id":"desk-1","mutation":{"ops":[
  {"op":"rename","id":"walk","from":"Walk.md","to":"Ridge.md","update_refs":true}
]}}
JSON

field_peer sync field/desk.db '{"log":"field/log.db"}' --apply
field_peer sync field/camp.db '{"log":"field/log.db"}' --apply
field_peer view field/camp.db
field_peer receipt field/desk.db '{"id":"desk-1"}'
```

The first query already includes `Walk.md` locally. The first two files are one log entry. The second entry moves the record and rewrites the link in `Trip.md`. Both heads now have sequence 2 and the same hash. `view` returns the visible and confirmed files, receipts, queued work, conflicts and rejected requests. Inspect `receipt.state` on submission and `receipts` after sync. A successful command can persist a rejected edit as evidence.

Repeated submissions with the same key on its originating device return the existing decision. Use a fresh key for corrections and a unique name for each device. For guarded writes add `"if_version":N` beside `"id"` using the local version from a read. This counts durable state changes, including decisions in the offline queue. It is separate from the shared log sequence.

## Share attachment bytes

Continue with the two device databases above. Each device needs a dedicated SQLite file for its own bytes and access to one shared store alongside the shared log. They use exactly the same format as [SQLiteFileStore in the SDK](sdk.md#exchange-bytes-between-independent-devices). All data is plaintext. Use private, local storage.

```sh
set -eC
printf 'Trail closed at noon.\n' > field/notice.txt
field_peer put-file field/camp.db \
  '{"files":"field/camp.files","id":"notice-1","file_id":"notice","path":"Signs/notice.txt"}' \
  --apply < field/notice.txt
field_peer sync field/camp.db \
  '{"log":"field/log.db","files":"field/camp.files","shared_files":"field/log.files"}' --apply
field_peer sync field/desk.db \
  '{"log":"field/log.db","files":"field/desk.files","shared_files":"field/log.files"}' --apply
field_peer get-file field/desk.db \
  '{"files":"field/desk.files","file_id":"notice"}' > field/received.txt
cmp field/notice.txt field/received.txt
```

- `put-file` reads up to 64 MiB of raw bytes from stdin. Pass the JSON as a command argument. `id` names one mutation, `file_id` is the stable identity, `path` is the exact collection path. Check the receipt, as with `submit`. Specify `size` and/or `revision` (`sha256:` plus 64 lowercase hex digits) to check the input, particularly with a pipeline. Empty files are valid.
- For a replacement use a new mutation ID, the same file ID and path, and `if_revision` with the previous digest. Retry an interrupted request with the original ID, path, guard and bytes. A known upload yields its stored decision even after a later replacement. If the prior request cannot be matched, the host refuses with `mutation_collision`. A rejection at first submission may have no retained request. Use a new ID to correct it.
- `get-file` accepts `file_id` or the exact `path`, optionally `if_revision`. It checks both size and SHA-256 before writing binary stdout. Errors use stderr and a nonzero exit. Redirect to a new file, since shell redirection can truncate an existing one before the command starts.
- If publication of a local file fails, the peer still tries to fetch already confirmed files before returning the upload error. The blocked request stays pending. See the [transfer model](transfer-model.md) for assumptions and a counterexample to the earlier ordering.
- Passing both paths to `sync` copies new bytes before publishing their descriptors. The receiver copies live revisions after committing the metadata. Repeating the same sync fills missing content even at an unchanged head. Counts appear under `files.published` and `files.fetched`. With neither path, sync is metadata-only. Do not rely on that mode to seed a shared byte store.
- Keep both members of each pair. A device retains its own superseded and rejected versions. An exchange can leave unreferenced objects, for example after losing an append race. Each file store is append-only. A download never causes a peer to upload previously private objects. The host cannot recover files that have been discarded from every store.

Run `make native-peer-tests sdk-file-interrupt`. The interruption test uses the real SDK and a separate SQLite probe build of the CLI. It interrupts the sender's byte insert and intent, shared byte insert, log append, both receipt commits and destination insert, before and after each step. The other implementation reopens the stores and retries the original request. All six directions among native Node, Wasm and standalone Blood are covered.

## Use a browser or a second program

For a single file that carries the log and every version of its attachments, [use `peer backup` and `peer restore`](backup.md#restore-a-full-backup-into-a-native-log). Restore previews the affected paths by default.

Use JSON to carry only history or a device queue. These files omit the actual attachment bytes.

```sh
field_peer export field/log.db > field/log.json
field_peer export field/camp.db > field/camp.json
field_peer import field/backup.db - --apply < field/log.json
```

`import` verifies an archive and initializes a new store. Never run two independent writers under a copied device identity. Use `join` for another writer. To publish a verified continuation of a log, use `field_peer extend field/log.db - --apply < new-log.json`. This checks the old history as a prefix and publishes the entire suffix in one SQLite transaction. It refuses a fork even when the other history is longer. See [exchange](exchange.md) for the browser and offline files.

`peer serve FILE` reads one JSON session command per line. Its first line is the current status. Send `{"action":"view"}` or `{"action":"plan","operations":[{"op":"query"}]}`. Other actions include `status`, `receipt`, `witness`, `holder`, `checkpoint`, `verify` and `read`. Add `--apply` at process startup to enable `submit`, `offer`, `receive`, `append` and `extend`. In this mode `extend` takes the archive in `state`. No session command opens a second path. For a custom transport, use [exchange pages](replica.md) and confirm every append by reading it back.

## Embed in Blood

The [separate application](../examples/blood-library/main.blood) opens three `mdbase.ReplicaStore` handles. Try `make library-client` and `build/library/example build/field --offline` twice. The first run simulates losing a reply after a successful append. The second reopens the stores and repeats the request without adding another row.

- Pass `{collection,initial?}` as an object to `ReplicaStore.open(path,options)` for a log. Add `device` for a peer. Without `initial`, reopening does not constrain the seed. An empty options object discovers an existing store. Set `read_only` to open it with a read-only SQLite connection.
- `store.command(request)` uses the same protocol as `serve`. `peer.sync(mut log,options)` performs the full exchange. `log.fork(options)` creates a verified portable peer archive for a new device.
- `peer.sync_files(mut log,options,local,shared)` takes the two attachment database paths explicitly. To use in-memory byte buffers, open `AttachmentStore.open(path,create)`, defer `close_attachments(move files)` and use `peer.put_file(files,request,bytes)` and `peer.get_file(files,request)`. Omit the CLI's `files` field when passing an open store.
- Check `valid` and any receipt in the response. I/O failures use `CliError`. Always `defer mdbase.close_replica_store(move store)` after opening. Keep each handle on its owning thread.

## Concurrency and limits

The reader compares the database identity, schema, contiguous log, recorded head, queue and archive checksum. It replays the planner before admitting a prefix. A resident handle uses SQLite's connection-local `data_version` to detect other writers. Planner work occurs without a database write lock. Publication checks the prior row again under `BEGIN IMMEDIATE`, appends only new entries and updates the queue and generation together. Losing the race discards the working state and retries against the newly verified history. A version precondition still applies after this retry.

The two endpoints commit independently. After a crash, reopen the writable store to permit SQLite recovery and run sync again. An append counts only after replay on the originating device. A page carries at most 64 entries. Sync stops after 128 rounds by default. Increase `rounds` for large backlogs or retry to resume. `round_limit` may follow successful partial progress. The native store caps an archive at 128 MiB and 200,000 entries. Cold open replays history, and each write still computes the whole archive checksum.

Use a private directory and local filesystem. Keep the core journal, checkout metadata and SQLite sidecars together. Do not point a low-level writer at a folder adapter's private `peer.sqlite`. There is no network service, authorization, encryption, garbage collection or production Connect sync protocol here.

`make native-peer-tests` runs cross-client tests and interrupts actual SQLite transactions. `make native-peer-race` competes for the same log, record name and offline queue from four processes.
