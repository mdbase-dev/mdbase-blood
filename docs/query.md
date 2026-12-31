# Query plans

Both CLIs accept the regular query flags with `explain`.

```sh
build/mdbase -C examples/tasks explain --type TASK \
  --where 'status == "open" && priority > 2 && due <= "2027-01-05"'
```

```js
const query = { types: ['TASK'], where: 'status == "open" && priority > 2 && due <= "2027-01-05"' };
const {candidate, exact, requirements} = await db.explain(query);
const {paths} = await db.query(query);
```

The portable operation is `{op:"explain_query", ...query}`. The plan for this example requires membership of `task`, a stored `status` equal to `open` and a date comparison on `due`. Some records can use a default priority, so filtering stored priorities would be unsafe. The answer has `exact: false` and the CEL evaluator decides which rows match.

## What a store can rely on

- The `candidate` combines `all`, `none`, `and`, `or`, `not`, `type`, `folder`, `compare`, `folded_contains`, `body_contains` and `links_to`. The field describes a path or a sequence of keys in the persisted record, including fields derived from its path.
- A candidate is necessary. For an unsupported condition a provider can always keep every record. Negating an approximate test can lose matching records, so the compiler only emits `not` for complete inner tests.
- `exact` applies to membership in the whole condition, including the type filter. It does not certify ordering, projections, warnings, grouping or a page. In particular a missing field is null for `status`, while `raw.status` can signal a missing-key error. Both may use the same stored comparison and differ in exactness.
- Use `iso_date` comparisons to discard a value only if it also has the ASCII shape `YYYY-MM-DD`. Keep other values. A schema that can introduce timestamps prevents string comparisons on that path even for `raw`.
- Folded substring tests lowercase using CEL semantics and map final sigma to ordinary sigma. They can admit extra values. Link keys include the historical final segments for normalized links. Configuring an ID field disables that shortcut.
- `requirements` reports the Core compiler's body, links, effective fields, context, time and modification-time flags. It describes that plan only. A provider also needs data for its own ordering, materialization and diagnostics.

For inspection, `{op:"query_candidates", ...query}` returns `{valid, exact, paths}` in path order, before pagination. It applies the candidate to every record and skips residual evaluation. Use `query` for the application result and its diagnostics. Recompile after a catalog change.

`node scripts/query-candidates.mjs` compares plans with the pinned Rust compiler and checks that the native and WebAssembly candidate paths include every Rust match. For exact plans it also checks the reverse inclusion. This is empirical coverage.

## Selective lookups in an open session

An open session can reuse a field across changing values and orders. The engine first tries to reuse the [ordered result](sessions.md#repeated-queries). For a new query it can narrow membership by exact file path, type names, or equality with literal text or a boolean on a stored field. This includes a disjunction of up to 32 choices on the same field. A leading equality in a conjunction can safely reject a record before a more expensive expression. Unknown defaults, explicit `raw` selections, typed timestamps and expressions that could produce warnings may require a scan. A type restriction still applies before context or projection evaluation.

```js
const options = { limit: 10, 'x-blood-candidates': true };
for (const id of ['000120', '000012']) {
  const result = await db.query({ ...options, where: 'title == "Task ' + id + '"' });
  console.log(result.paths, result.meta['x-blood-candidates']);
}
```

The optional report includes `mode` (`build`, `reuse`, `path`, `none`, `window` or `scan`), `indexed`, the number of records `evaluated` by the residual evaluator and a field when applicable. Building the column reads the inventory. The count measures subsequent evaluations. More than half the records in a lookup triggers a sequential scan. Ordering and diagnostics retain the original inventory order on equal inputs.

[Text ranges and list membership](../src/query_range.blood) use the same cache. A range accepts one bound or two bounds joined by `&&` on the same field, such as `title >= "A" && title < "B"`. A tag check can use `tags.exists(t, t == "urgent")` or `"urgent" in tags`. Each distinct tag contributes at most one posting per row. Missing or unexpected values, possible timestamps, long strings and lists of more than 32 items stay in the candidate set. This lets the regular evaluator report type errors at their original positions. If more than half the rows would require evaluation, a scan avoids sorting the candidate positions.

[Substring tests](../src/query_text.blood) can read an ordinary text field or `file.body` directly, including `file.body.lower().contains("needle")`. The first body search still examines every candidate. A saved window can reuse the matches and recheck just the edits. The portable store plan and the SQLite index format are unchanged.

The four most recent columns are kept per session. Each has a limit of 65,536 records, 131,072 postings and 4 MiB of logical key bytes. Text keys longer than 256 UTF-8 bytes bypass field lookup. A large batch of additions or a catalog replacement clears the columns. Ordinary edits and small moves update and relocate them in place.

`node scripts/bench-lookups.mjs --size 50000 --rounds 36` generates 50,000 synthetic tasks and checks 181 queries and 36 edits per target. It includes the JS round trip. A local Linux x86-64 run gave these times in milliseconds. The first title is one measurement. Other columns are medians. The earlier binaries came from the same checkout before the lookup work and used the same driver with `--baseline`.

| Target | First title | New title literal | Two titles | Exact path | Edit | Lookup after edit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native, earlier | 14.35 | 13.30 | 16.41 | 89.04 | 0.29 | 11.59 |
| Native, indexed | 12.46 | 0.25 | 0.27 | 0.16 | 0.13 | 0.20 |
| WASM, earlier | 23.47 | 16.09 | 18.84 | 251.05 | 0.16 | 15.59 |
| WASM, indexed | 29.90 | 0.14 | 0.15 | 0.09 | 0.06 | 0.15 |

The new run spent 437 ms and 584 ms opening the sessions respectively. Both are in memory. Transport scheduling, allocator state, compilation and host load vary. The query loop also checked that each old key disappeared on edit. No disk writes were timed.

### Check an accelerated query

For a control on the same snapshot, call `db.query({...query, 'x-blood-full-scan': true, 'x-blood-candidates': true})`. The ordinary `query` command will visit every record, skipping the SQLite provider, posting lists, simple predicate shortcut and saved orders. The parsed collection, type membership and link resolution are still resident. Window bounds and grouping limits still apply. A control scan leaves the other orders usable, so it can check a warmed session after a notification. See the [matched workloads](verification.md#resident-query-comparison).

## Materialized keys and physical plans

```sh
build/mdbase -C examples/tasks profile \
  --where 'priority >= 2 && !(status == "done")' --sort=-priority
```

`db.profile(query)` asks if an index with complete effective metadata can decide **all** of the membership test and every order term. `db.explain(query)` answers the separate question of what a provider can safely prune using persisted values. The two can differ because of read defaults. A supported profile describes the required columns, scalar kind checks, binary keys and sort directions. Append the ascending record path to break ties. A provider still needs a complete index for the same snapshot and catalog. This API does not run arbitrary predicates as SQL.

A false `diagnostics_exact` means the evaluator still has to check for per-record warnings. For example, `record.priority == 2` can encounter a missing key. The physical test can identify matches, but complementing that test would turn missing-key errors into matches. `record.priority != 2` therefore returns `supported: false`. The complete evaluator remains available. The profile also declines ambiguous date comparisons, computed order aliases, unsafe name folding and oversized expressions.

```js
const { version, keys } = await db.indexKeys([
  { value: 9007199254740993n },
  { value: '2026-12-30', types: ['task'], path: ['due'] },
  { segments: ['a.b'] },
  { segments: ['a', 'b'] },
  { kind: 4, key: 'eda080' }
])
```

The portable operations are `query_profile` and `index_keys`. Version 2 stores a numeric kind and a binary key represented here in lowercase hex. Compare kind first and then bytes in unsigned lexicographic order. Booleans sort before numbers, then annotated times, plain strings, lists, maps and null. Lists and maps use length alone. Null and missing share an atom. Time keys store UTC seconds and nanoseconds. An invalid date stays text. Integer and floating values share an exact numeric order. Supply JavaScript `bigint` for large integers.

An entry can encode a value, an epoch timestamp in `mtime` milliseconds, or a structural field path in `segments`. A supplied kind and key instead request wire validation. Invalid UTF-8, impossible times and noncanonical numeric encodings are rejected. A batch accepts at most 65,536 entries and 16 MiB of binary key material. The optional second argument to `indexKeys` limits individual keys to at most 1 MiB. Per-entry errors distinguish `invalid` from `too_wide`.

[Codec checks](../scripts/index-keys.mjs) compare both builds with Connect on 23,332 entries, including arbitrary IEEE doubles passed to the Rust API by their exact bit patterns. [Profile checks](../scripts/query-profile.mjs) compare 4,848 decisions across four catalogs.

## Continue an ordered query

Use `page(query, after?)` on a collection, resident session, history or SQLite history. In a resident session or store, `pages(query)` asks for the next batch only when you continue the loop.

```js
const q = { types: ['task'], select: ['title'], order_by: [{ field: 'due' }], limit: 50 };
for await (const page of db.pages(q)) {
  for (const row of page.results) console.log(row.path, row.values.title);
}
```

To resume later, save `meta.next_cursor` from an individual page. Stop on `null`. Pass the saved object back as the second argument to `db.page(q, cursor)`. On the wire use `op: "query_page"` and place the cursor under `after`. Both command-line tools accept a cursor or the previous result on stdin with `--after -`.

```sh
build/mdbase -C examples/tasks page --sort=-priority --limit 1 --select title --clock 2026-11-03T15:30:00Z |
  node bin/mdbase-blood.mjs -C examples/tasks page --sort=-priority --limit 1 --select title --after -
```

This is a Blood extension. The order uses the same scalar comparisons, directions and ascending path tie-break as `query`. Total count, group summaries and diagnostics cover the whole query. The page size can change between requests. Keep the rest of the query and the inventory order unchanged. The cursor binds the sorted values, path, captured time, session version, catalog and inventory. A SQLite history binds the absolute log version and digest so a checkpoint can survive a restart. With a stale or malformed bookmark the engine returns `stale_cursor`. Restart from the beginning if the collection changed. A cursor can contain sensitive field values. Its checksum detects damage and carries no authentication. Use it only with a trusted host.

The first page hashes the inventory, evaluates candidates and sorts all matches. One order is cached per resident collection. Later pages binary-search the preceding position and project just the requested rows. Eviction makes a subsequent request rebuild the order. Separate CLI invocations always reopen. Set `'x-blood-page': true` to report `mode` (`build` or `reuse`) and `evaluated` (candidate count for ordering, excluding projection). Default page size is 100. Requests allow 1–1,024 rows, zero offset, at most 64 sort terms and at most 65,536 source records. Key bytes are capped at 1 MiB per row, with a 32 MiB estimated order budget. Grouped queries also have the regular 1,000-row metadata bound.

`node scripts/query-pages.mjs` interleaves both targets over 306 queries and checks all 9,827 rows on 1,342 pages against the independent unpaged Rust results. It edits records between runs and checks both engines refuse 32 stale resumes. `node scripts/bench-pages.mjs --size 50000 --limit 100` verifies every projected value and path in a separate deterministic order. On one shared Linux x86-64 run after session open, the first page took 321 ms native and 589 ms in WebAssembly. Median subsequent pages took 0.72 ms and 0.79 ms. All 500 calls together took 719 ms and 997 ms. These are end-to-end times including transport, excluding the verification loop. Opening the sessions took an additional 405 ms and 538 ms respectively.

## Capture modification times

`file.mtime` is a CEL timestamp. A field selection returns an RFC 3339 string under `mtime` or null. Use `has(file.mtime)` in expressions. An absent value or an instant outside years 0001 through 9999 supplies no CEL member. As in Core, ordering by `file.mtime` works directly. Direct grouping or summarizing on this field requires a qualified metadata profile. An explicitly named computed selection can supply the timestamp to a group or summary.

```sh
build/mdbase -C examples/tasks query --file-times --select title,file.mtime --sort=-file.mtime
build/mdbase -C examples/tasks watch query --file-times --sort=-file.mtime --limit 10
```

Both CLIs accept `--file-times` for `query`, `page`, `view`, `base` and watched queries and Bases. Native `session` can also capture these times at open. `openDirectory` and `watchDirectory` use `{fileTimes:true}`. This reads the local filesystem's modification time, rounded down to milliseconds. A copy or a touch can change it. During a live watch, a timestamp-only update can advance the session version and refresh the result with an empty `events` list. The default is off.

For an in-memory collection, pass `mtimes` in the open options or in the raw collection request. Use exact record paths with signed Unix milliseconds. In a resident session pass a partial map to `sync` or `observe`, even with an empty file delta. A null entry clears a time. Replacing or deleting bytes without supplying a new time clears the previous observation. Unchanged records retain theirs. The JavaScript `snapshotWithTimes()` and Python `snapshot_with_times()` API return both maps together. A timestamp change invalidates a page cursor. A saved Bases view uses these times unless its `observations[path].modified_ms` explicitly overrides one.

```js
const files = { 'a.md': 'one', 'b.md': 'two' };
const db = await openSession(files, { mtimes: { 'a.md': 0 } });
try {
  await db.sync({}, { mtimes: { 'b.md': 1767225600123 } });
  console.log((await db.query({
    where: 'has(file.mtime)', select: ['file.mtime'],
    order_by: [{ field: 'file.mtime', direction: 'desc' }]
  })).results);
} finally {
  await db.close();
}
```

For [history](history.md), include `mtimes: {}` in the initial state to track future confirmed writes or supply the existing times. On a change of bytes each record takes the mutation's `clock_ms`. A missing clock leaves a changed record without an observation. Renames and identical writes preserve the previous time, even with a different mutation clock. Rewritten references get their own updates. Previews and failed batches roll back. The times survive checkpoints, verified log replay and SQLite restarts. A history without this optional map retains its original wire shape. Attachment descriptors have separate semantics.

`node scripts/modified.mjs` calls Rust's provider-facing `QueryPlan::evaluate` and `compare_evaluated` with real `QueryRecord.mtime` inputs. The fixture convenience runner always supplies `None`. The comparison checks 440 queries over ten changing inventories, including diagnostics, computed summaries, offset boundaries, missing values and both signed 64-bit endpoints.

## Projecting record metadata

For a working provider, see [indexed sessions](indexed.md).

`indexManifest()` returns an ordered list of effective fields, the record count, budget and generation. `indexRows()` supplies exactly those columns in the same order for every row. Both work on collections, sessions, histories and SQLite-backed histories. The corresponding Python calls are `index_manifest` and `index_rows`.

```js
const spec = {fields:['status','due','priority'], body:false};
const {generation} = await db.indexManifest(spec);
for (let offset=0; offset!==null;) {
  const batch = await db.indexRows({...spec, generation, offset, limit:128});
  for (const {path,types,fields,mtime} of batch.rows) {
    console.log(path, types, fields, mtime);
  }
  offset = batch.next_offset;
}
```

* Leaving out `fields` selects `priority`, `points` and up to 14 more top-level schema properties. `preferred` replaces the initial list and `max_fields` can lower the cap. Explicit field lists keep the supplied order. Each name is one literal segment, even if it contains periods. The maximum is 16 fields.
* A field contains a kind, hexadecimal key and temporal hint. A missing field or a null sorts with kind 255. A cell that exceeds `max_bytes` (default and maximum 8,192) has `{error:'too_wide'}`. The body is folded for substring search with NUL replaced by U+FFFD and is omitted with the same error above 1 MiB. A consumer must decline queries that need unrepresented data.
* `paths` may provide an explicit list of up to 65,536 exact paths. Missing inputs are returned in `absent`. The limit is 1–512 positions and the default is 128. Large responses can end early. Always follow `next_offset` until it is null.
* The generation is the SHA-256 fingerprint of the length-framed resource paths and digests, field identities, semantic version 1.3, key codec 2 and projection version 5, using Connect's framing. Changing just a record keeps this identity stable. Capture the session version together with the generation and coverage settings. A stale generation produces `stale_index`. A host still has to serialize writes against row projection or detect and retry any change of version.

[Projection checks](../scripts/index-rows.mjs) compare 4,522 projected rows with Connect's Core in UTC and Melbourne across both builds. These include 576 unrepresentable cells, raw byte digests, repeated paths, nullable fields, large integers, temporal hints, read defaults and path fields.
