# Resident collections

A session owns one collection in Blood. It caches parsed records, path and ID lookup, normalized collisions and unique values. Use one session per collection. The two adapters expose the same asynchronous methods.

```js
// Node
import { openSession } from '../lib/node.mjs';
const db = await openSession(files, { backend: 'native' }); // default 'wasm'
```

```js
// Browser or worker
import { wasmSessions } from '../lib/index.mjs';
const open = await wasmSessions(await fetch('/mdbase.wasm').then(r => r.arrayBuffer()));
const db = await open(files);
```

`files` is a mapping of canonical relative paths to UTF-8 text. Include configuration, schemas and any other resources the collection needs. The host must apply its own file access and size policies. The JavaScript layer passes a clock and per-mutation random seed unless supplied by the caller. An optional second argument to `open` accepts `now` and `seed` functions for deterministic use.

```js
try {
  const { version } = db;
  const operations = [
    { op: 'update', path: 'a.md', patch: { status: 'open' } },
    { op: 'query', where: 'status == "open"' }
  ];
  const preview = await db.plan(operations, { ifVersion: version });
  if (preview.valid) {
    const result = await db.run(operations, { ifVersion: version });
    if (result.valid) console.log(result.results[1].paths);
  }
} finally {
  await db.close();
}
```

- `db.version` starts at one. `db.catalog` is a copy of the latest accepted catalog. `await db.snapshot()` exports every current text file.
- `plan` previews. `run` publishes changes only after the catalog and every operation succeed. Use the `valid` flag before accepting a result. Changes in a failed response describe the draft and should be discarded. A second call recomputes time and random defaults unless you pass the original inputs.
- [`await db.observe(changes, {ifVersion})`](watch.md) imports one observation window and reports the matching move, field and catalog events with the new version.
- `await db.sync({'a.md': text, 'deleted.md': null}, {ifVersion})` imports a group of external file changes. A broken catalog or an unsafe path rejects the whole group. Individual invalid notes can be imported and inspected with `plan` or `validate_all`.
- A stale version returns `concurrent_modification`. Use `if_revision` on an individual mutation when only its source note must match. Neither condition locks the filesystem.
- `execute` throws on a failed operation and includes the full response in `cause`. Convenience methods include `read`, `query`, `create`, `update`, `rename`, `delete`, [`mergeStrategies` and `previewMerge`](editor.md#review-and-resolve-a-conflict), `listBases` and `executeBase`.
- State is in memory only. Use the [directory adapter](recovery.md) for disk writes. WASM calls execute on the calling thread, so use a worker for large collections. A native session owns a subprocess. Always close it.

## File additions, removals and moves

A [record-only patch](../src/inventory.blood) reuses the parsed records. The engine validates all paths first, replaces changed records, compacts deletions and appends new paths in patch order. It translates the path, identifier, stem and uniqueness indexes through the same position map. An observed move can acquire new fields from the new file path.

A change to a normalized collision group, resource, nested collection boundary or unindexed file takes the complete snapshot path. Both paths accept invalid record text for later diagnosis. A failed catalog load leaves the old bytes, indexes and version in place.

## Link queries

A query or CEL evaluation of `file.backlinks` or `file.hasLink(...)` builds two lists of record positions per note. The lists track both directions of each distinct resolved edge, including self-links and embeds. Repeated links still appear in `file.links`. Unresolved and ambiguous links contribute no incoming edge.

```js
const referenced = await db.query({
  where: 'file.backlinks.size() > 0',
  select: ['file.path', {name: 'sources', expr: 'file.backlinks'}]
});
```

The first use scans every record. Later queries reuse the graph. Up to 64 changed sources refresh lazily. A changed ID, a larger batch or a new set of paths or catalog definitions discards the graph. It is reconstructed on demand. Each query still evaluates CEL for its candidate rows. The [backlink tests](../test/backlinks.test.mjs) check planned writes, rejected batches and sessions that stay open across these changes.

## Repeated queries

For a filter on a record's own fields and a sort on stored, effective or file values, a [query index](../src/query_index.blood) remembers which records matched and a prefix of their ordered positions. It shares this work across page, body and selected field changes. It never stores the selected values or the note text. Reads hydrate each page from the current records. Content and timestamp changes mark positions for evaluation on the next query. The order can include nested fields, `raw` values, `file.mtime` or `file.path` as a tie-breaker. A record-only patch removes deleted matches, moves surviving entries into the new order and marks newly appended paths for evaluation. A new catalog or change to a normalized collision group replaces the index.

The prefix is kept in blocks of up to 64 extra positions. If a changed record moves beyond the last known clean row, its rank among unseen matches is unknown. The safe prefix shrinks. A page beyond that prefix rebuilds the order from membership, without running the filter again. Edits never commit on a query.

Each session retains at most eight orders, each with at most 65,536 membership bytes, 4,096 positions and an 8 KiB key. The slot is discarded after more than 64 distinct dirty positions. Larger queries still run. A query with a context, cross-record links, computed columns, grouped summaries or a clock-dependent expression uses the ordinary evaluator. A predicate diagnostic also disables reuse so that errors on other pages remain visible.

Add `'x-blood-index': true` to a session query for optional `meta['x-blood-index']` observations. The mode reports `build`, `reuse`, `refresh`, `refill` or `scan`. `evaluated` counts records tested for membership, and `prefix` counts ordered positions available for the result. This field is absent on the general execution path.

A separate [field lookup](query.md#selective-lookups-in-an-open-session) can reuse the same column across changing equality tests, text ranges and tag filters. It keeps uncertain records for CEL evaluation so that type errors still reach the caller. The [timing comparison](verification.md#changing-filters-in-an-open-collection) separates first use and repeated requests. Ask for `x-blood-candidates` to see the lookup and residual count.

### Saved views

Windowed `executeBase` calls have their own [single-view index](bases.md#moving-through-an-open-collection). It can refresh an ordinary edit without revisiting the other notes' filters or formulas. Changing the requested offsets or displayed properties keeps the same order. It is independent of the eight CEL query orders.

## Protocol

Run `build/mdbase --session` to start empty, or [open a directory](native.md#keep-a-collection-open) with `build/mdbase -C notes session` and read the initial `open` reply. Send one JSON object per line and read one JSON reply per line, in order. The native input limit is 128 MiB per line. A final unterminated line is processed at EOF. The first command opens a collection. A successful repeat open replaces the previous snapshot. Every reply includes the current version.

```json
{"action":"open","files":{"a.md":"hello\n"}}
{"action":"run","operations":[{"op":"read","path":"a.md"}]}
{"action":"plan","operations":[{"op":"delete","path":"a.md"}],"if_version":1}
{"action":"sync","changes":{"b.md":"new\n"},"if_version":1}
{"action":"snapshot"}
```

The [WASM ABI](../src/session_abi.blood) uses the same messages without line framing. Call `mdbase_session_new()` and preserve the nonzero 64-bit opaque handle exactly, including the high bit. Call `mdbase_session_command(handle, ptr, len)` with UTF-8 input. It executes once and returns the reply size. Call `mdbase_session_output(handle, ptr, capacity)` to copy the reply. Insufficient capacity returns the required size without consuming it. A command with an outstanding reply, a stale handle or invalid UTF-8 returns zero. Free host buffers using their original allocation sizes. `mdbase_session_close(handle)` drops the state and returns true once. Never use a handle in another WASM instance.
