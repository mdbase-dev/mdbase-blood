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

The four most recent columns are kept per session. Each has a limit of 65,536 records, 131,072 postings and 4 MiB of logical key bytes. Values and queries wider than 256 UTF-8 bytes bypass field lookup. A large batch of additions or a catalog replacement clears the columns. Ordinary edits and small moves update and relocate them in place.

`node scripts/bench-lookups.mjs --size 50000 --rounds 36` generates 50,000 synthetic tasks and checks 181 queries and 36 edits per target. It includes the JS round trip. A local Linux x86-64 run gave these times in milliseconds. The first title is one measurement. Other columns are medians. The earlier binaries came from the same checkout before the lookup work and used the same driver with `--baseline`.

| Target | First title | New title literal | Two titles | Exact path | Edit | Lookup after edit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native, earlier | 14.35 | 13.30 | 16.41 | 89.04 | 0.29 | 11.59 |
| Native, indexed | 12.46 | 0.25 | 0.27 | 0.16 | 0.13 | 0.20 |
| WASM, earlier | 23.47 | 16.09 | 18.84 | 251.05 | 0.16 | 15.59 |
| WASM, indexed | 29.90 | 0.14 | 0.15 | 0.09 | 0.06 | 0.15 |

The new run spent 437 ms and 584 ms opening the sessions respectively. Both are in memory. Transport scheduling, allocator state, compilation and host load vary. The query loop also checked that each old key disappeared on edit. No disk writes were timed.
