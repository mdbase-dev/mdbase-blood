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
