# Watching a collection

Watch a trusted local folder directly with the [standalone executable](native.md) or use the Node CLI. Both write newline-delimited JSON. The first line has `kind: "ready"`, the current version and the catalog. Subsequent `change` lines carry a new version and an `events` array. Use Ctrl+C to exit or `--count 2` to stop after two event batches.

```sh
build/mdbase -C examples/tasks watch
build/mdbase -C examples/tasks watch query --where 'status == "open"' --select title,priority --sort priority --limit 10
build/mdbase -C examples/bases watch base Views/Estimates.base --property-types '{"due":"date"}' --limit 1
```

`watch query` includes a fresh `query` result on every line. `watch base` includes the `base` result and supports saved view options including index, paging and row properties. An invalid initial query or view stops the command. A later evaluation failure leaves the events intact, adds `query_error` or `base_error` to that line and keeps watching. Supply `--clock` to evaluate each batch at a fixed instant. Polling alone does not emit clock ticks.

The watcher is read-only and rejects `--apply`. Use `--interval MS` to change the one-second polling interval. Both CLIs wait at least five seconds before reporting membership changes. A temporarily missing file that returns at its original path can end that wait early. Scans retry after busy journals and invalid catalogs, report the problem to stderr once per distinct failure and preserve the last accepted state.

To use the Node CLI, substitute `node bin/mdbase-blood.mjs` for `build/mdbase`. That route defaults to WASM and accepts `--native` to run Blood in a subprocess.

Pass `--file-times` to `watch query` or `watch base` to include [local timestamps](query.md#capture-modification-times). A timestamp-only change can then produce a new version and view result with an empty `events` array. In Node, set `fileTimes: true`.

## Node

```js
import {watchDirectory} from 'mdbase-blood/node';

const notes = await watchDirectory('examples/tasks', {
  intervalMs: 1000,
  onError(error) { console.warn(error.message); }
});
const query = {where:'status == "open"',limit:10};
const unsubscribe = notes.onChange(async ({version,events}) => {
  const {paths} = await notes.query(query);
  console.log(version,events,paths);
});
console.log((await notes.query(query)).paths);
// When the application closes, call unsubscribe() and await notes.close().
```

The directory watcher exposes `read`, `query`, `listBases`, `executeBase`, `plan`, `snapshot`, `version` and `catalog`. Previews have no effect on disk or the watched state. Use the normal [directory writer](recovery.md) to apply an edit. An optional `AbortSignal` stops polling. `await using` works on hosts with explicit resource management.

- Live mode scans once a second by default. CLI `--interval MS` or Node `intervalMs` sets the interval. Each scan compares the observed files with the last accepted state. A file appearing or disappearing opens a window for detecting moves. The watcher waits at least five seconds from the first such observation to publish the final changes in that window. Node `windowMs` can extend that period. While a window is pending, reads still reflect the prior state.
- For manual reconciliation, set `intervalMs:0` and call `await notes.refresh()` after a complete external batch. Each manual scan in this mode is an independent observation window. In live mode `refresh()` forces a full scan and respects a pending move window. The result contains `version`, `events` and `pending`. Overlapping scans run in order.
- The scanner uses filesystem identity, size and timestamps to reuse unchanged text between full reads. It rereads the files at least once every 30 seconds of polling and on explicit refresh. Directory commits always compare file bytes. The scan is synchronous and proportional to the number of files. Use a worker for large collections with an interactive UI.
- An unsafe read, busy journal or invalid catalog leaves the previous state usable. Check `notes.lastError`, subscribe with `onError`, or handle a rejected `refresh()`. Automatic polling retries. Repeated identical errors are reported once until recovery. A malformed individual note can still enter the snapshot and produce validation diagnostics.
- Each subscriber receives its own copy of a batch. A rejected listener is reported to error subscribers and other listeners still run. Listeners are invoked in order without waiting for their asynchronous work. Use the event payloads or a version check when reading across an asynchronous boundary.
- This is a local observation stream. There is no durable event log. An edit and a revert between scans can disappear entirely. A multi-file save made by a different editor can span observations. Do not depend on one notification per write. Closing discards pending observations.

## Blood sessions and browsers

A host that already has external changes can skip the directory scanner. `await db.observe(changes, options)` imports the changes in one [session](sessions.md) command and returns an observation with `events` on success. Values in `changes` are file text or `null` for a removal. The optional `previousIds` and `fileIds` map collection-relative paths to opaque string identities such as device and inode pairs. `ifVersion` guards the whole batch. The host supplies one complete observation window per call.

The wire command is `sync` with an extra `watch` object. Supply a unique `id` prefix and a UTC `observed_at` instant. `previous_ids` and `file_ids` are optional. The JavaScript adapter provides the prefix and time. [Blood](../src/watch.blood) checks the old and new catalogs and indexes, matches [moves](../src/moves.blood), compares raw and path-stored values, and returns the event batch with the new version.

Every event includes `id`, `observed_at`, `kind` and `path`. Creations, modifications and renames include current effective frontmatter. Renames include `previous_path` and are followed by a modification if content or path-stored values changed. A body-only modification has an empty `changed_fields` list. Config, type, contract, schema and lock changes identify their source path. A catalog change can alter a query even when no notes changed, so refresh on catalog events too.

[Tests for session observations](../test/observe.test.mjs) exercise the protocol on both engines. [Filesystem tests](../test/watch.test.mjs) cover a move split across live polls, stale reads during a journal lock, rejected catalogs and listener failures, as well as the CLI. [CLI integration tests](../test/live-directory.test.mjs) change a paged view, break and restore its definition, then check recovery after a refused scan and a real move.
