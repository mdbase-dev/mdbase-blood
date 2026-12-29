# Query a materialized collection

Use this optional provider for a long-lived collection with changing query bounds. It keeps a private in-memory SQLite database next to a resident Blood session. It has an upfront cost, uses more memory and spends extra time updating each affected record. Start with an [ordinary session](sessions.md) for small collections, exact-title lookups and repeated pages of a single query.

## Node

Node 22.18 or later includes SQLite. The default engine is WebAssembly. Use `backend:'native'` on a supported native host. No database file is created.

```js
import {openIndexedSession} from 'mdbase-blood/indexed';

const files = {
  'A.md': '---\npoints: 3\ntitle: Archive\n---\n',
  'B.md': '---\npoints: 7\ntitle: Books\n---\n'
};
const db = await openIndexedSession(files, { index:{fields:['points','title']} });
try {
  const q = {
    where: 'points >= 4', order_by: [{field:'title'}],
    select: ['points','file.path'], limit: 10
  };
  console.log(await db.explainIndex(q));
  console.log((await db.query(q)).paths); // B.md
  await db.update('A.md', {points:5});
  console.log((await db.query(q)).paths); // A.md, B.md
  console.log(db.stats());
} finally {
  await db.close();
}
```

The optional `index` object accepts the [projection settings](query.md#projecting-record-metadata). Leave it out to choose up to 16 fields from the catalog. For a known workload, provide just the fields used to **filter and sort**. Selected fields can come straight from the records. Set `body:false` to avoid keeping a folded copy of the body in SQLite. You can still return the original body.

## Python

Run `make shared` and set `PYTHONPATH=bindings/python`. The [Python binding](embedding.md) uses the same query compiler and projection format as Node.

```python
from mdbase_blood import Library

library = Library()
files = {"one.md": "---\npoints: 4\n---\n", "two.md": "---\npoints: 9\n---\n"}
with library.indexed_session(files, index={"fields": ["points"]}) as db:
    print(db.explain_index(where="points > 5"))
    print(db.query(where="points > 5")["paths"])  # two.md
    db.update("one.md", {"points": 6})
    print(db.query(where="points > 5")["paths"])  # one.md, two.md
```

## What runs where

1. Blood selects and validates the fields. It computes the generation, projects each effective value to a sort key and folds bodies. The hosts bind keys as BLOBs. Integer values never pass through JavaScript floating point.
2. The [Blood query compiler](../src/sql_query.blood) accepts a bounded subset of CEL and plain windows. Its SQL refers only to fixed names and numbered columns. Literal values, paths, type names and body needles are bound parameters. The host uses the trusted local engine for this operation.
3. A separate existence check over all relevant records verifies the coverage and kind requirements of the predicate and sort. For example, a missing `record.title` can trigger a warning on a row outside the page. The type filter restricts that check. An unrelated type missing the same property can still be ignored. A SQL NULL is an omitted key. The null sort atom is a distinct BLOB.
4. SQLite counts the entire match set and returns only the requested paths. Ordering ties use the ascending UTF-8 path. The original Blood evaluator [rechecks each returned record](../src/sql_select.blood) and validates the ordering while selecting fields and bodies. The private database and its owner are trusted for completeness.
5. The provider handles `query` calls. A missing column, unrepresented value, possible warning, unsupported expression, grouping, context, computed selection or result window above 4,096 rows uses the regular Blood query engine. The arguments and return shape are unchanged. Batches, cursor paging and saved views use the regular session paths.

`explainIndex` and `explain_index` show the coverage decision and SQLite's query plans. The size cutoff applies when the actual count is known. A plan can include a table scan. In particular, substring search uses `instr` on already folded bodies. `stats()` reports the last route, successful SQLite queries, hydrated rows, fallbacks, projection work and invalidations.

## Writes and recovery

Each session owns its SQLite connection. Node queues reads and writes in submission order. Python confines the handle to its creating thread. The host updates changed paths in one cache transaction after Blood accepts a write, including deleted paths, generated edits, rewritten links and timestamp-only changes. A catalog generation change or a nested collection boundary triggers a rebuild. A rejected write leaves the table untouched.

If a refresh fails, the host discards the table and preserves the result of the committed edit. Check `stats()` for the problem. Reads continue on Blood and `rebuild()` can restore the index. Closing discards both the session and the table. Capture a snapshot first if you need the files. The [durable operation log](store.md) is a separate facility.

## Checks

`node scripts/sql-queries.mjs` compares the two indexed sessions with a new Blood load and the Rust Core evaluator after every batch. The corpus exercises 2,688 queries, 14,947 returned rows and 3,867 diagnostics. In this run, SQLite answered 1,763 queries. The inputs include 190 edits, 15 moves, four rejected replacements and two different time zones. Across 48 snapshots there were ten full projections and 38 incremental refreshes. The test compares warnings in per-path order across stores and in output order between the two Blood builds. The [host tests](../test/indexed.test.mjs) also exercise forced failures, stale versions, reordered submissions, folded body size, 64-bit integers, hostile field labels and partial coverage.
