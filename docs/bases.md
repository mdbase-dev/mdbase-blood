# Obsidian Bases and TaskNotes

A collection needs the `obsidian.base` contract, a matching type, and the `base` record extension. See [the example directory](../examples/bases) for a TaskNotes Projects view and a compact example with summaries.

```sh
build/mdbase -C examples/bases bases
build/mdbase -C examples/bases base Views/Estimates.base 0 --property-types '{"due":"date"}'
```

Use `listBases()` to find a view and its source revision. The index is zero-based and refers to the order of declarations in the source. A name or renderer can appear more than once. Supply `if_revision` when opening a view from an earlier list to catch changes to the source. The example below uses a frozen snapshot.

```js
import { Collection, loadEngine, openDirectory } from './lib/node.mjs';

const engine = await loadEngine();
const db = new Collection(engine, openDirectory(engine, 'examples/bases').files);
const { bases } = db.listBases();
const view = bases.find(b => b.path === 'Views/Projects.base');
const result = db.executeBase(view.path, {
  index: 0,
  if_revision: view.revision,
  property_types: { due: 'date', scheduled: 'date' },
  clock: '2026-12-29T15:00:00.123Z'
});
for (const group of result.groups) {
  console.log(group.key, group.rows.map(index => result.rows[index].path));
}
```

The equivalent collection operation is `execute_base`. Include `property_types` explicitly in a raw request. The JS convenience method defaults the registry to `{}`. Define date properties and other captured property types as they are defined by the source host. For timestamps, `observations[path]` can supply `modified_ms` and `created_ms` with `created_origin` set to `create_log` or `import_birth`. Unsupported display cells carry `unavailable`. A missing input needed for filtering or sorting can stop the entire request.

## Inspect the view before reading rows

```sh
build/mdbase -C examples/bases explain-base Views/Projects.base \
  --property-types '{"due":"date","scheduled":"date"}' --candidate-paths
```

Use `db.explainBase(path, {candidate_paths: true})` in JavaScript or `db.explain_base(path, candidate_paths=True)` in Python. Include the same `property_types`, clock, timezone and observations as the view call. Explanations walk the source inventory and check the view and its revision. They do not run the complete filter, compute summaries or materialize the display rows.

- `semantic` lists the literal raw fields and tag capture needed by the filter, sort, group and summary expressions. `projection` also includes display fields. Both follow reachable formulas. A dynamic note access, more than 64 names or a property name over 256 bytes can refuse a partial projection. Whole-note execution is still available.
- `unavailable` identifies display columns with an unsupported expression or missing capture. Other errors can depend on individual note values. `group_direction` always describes the original view.
- `candidate` describes a conservative filter over raw frontmatter and exact file tags. `counts.excluded` records definitely false conditions. `counts.included` and `counts.unknown` both require exact evaluation. When requested, `candidate_paths` contains both sets in inventory order. Unknown inputs on the left of a condition stay unknown even when a later term is false. This preserves earlier errors.
- Day comparisons use the captured clock and a fixed zone for a small set of proven expressions. Named-zone midnight can be ambiguous. Other comparisons, property links and complex containers can require the complete evaluator. An explanation is a diagnostic for this snapshot. It grants no permission and cannot be submitted as a trusted execution plan.

In the example, the engine excludes six files and keeps three tasks. The project links need full resolution. The display also needs `scheduled` and `due`, which the filter and sort do not read.

## Use the candidate scan

```sh
build/mdbase -C examples/bases base Views/Projects.base --candidates --limit 2
```

```js
const page = await db.executeBase('Views/Projects.base', {
  candidate_scan: true, window: { offset: 0, limit: 2 },
  'x-blood-scan': true
});
console.log(page['x-blood-scan']); // { tested: 9, skipped: 6, projected: 3 }
```

The [scanner](../src/bases_scan.blood) checks raw note fields before resolving links or constructing the remaining file variables. Only a definite negative skips evaluation. It compiles its own read set from the view and keeps any field needed for a reachable formula. Windowed calls bind sort, filter, group and summary properties first. They bind display fields only on the requested page. Explicit `row_properties` always come from the original record. Dynamic reads that need every field keep getting every field.

All sources still go through document and tag capture. A note over 8 KiB, more than 128 properties or a deeply nested list goes through ordinary semantic evaluation. An explicit `max_steps` or `max_allocation` disables the optimization. Both strategies honor cancellation. Costs can differ near the default work and allocation limits. Use the default full scan to reproduce the original accounting.

`tested` counts raw checks, `skipped` counts known negatives and `projected` counts narrow semantic bindings. Counts refer to the current call. Reusing a cached order reports zeros, and an edit can test just one note. The flag is optional, including on Python's `db.execute_base`. The session keeps distinct order keys for the two strategies.

## Equal sort keys

A stable sort preserves the inventory order of rows with equal keys. The local directory adapter uses the record paths in lexical order. A host with its own captured order can pass `inventory_order`, an array of every record path exactly once. A replica with stable record IDs can provide the paths in record ID order. Include filtered records and the `.base` records themselves. Omit configuration, schemas, types and contracts. Use `db.query({select:['file.path']}).results.map(row => row.path)` to inspect the inventory in the example.

Each request checks for missing, unexpected and duplicate paths. An older capture with the wrong set of paths fails with `view_tie_order_not_captured`. The array specifies ordering only. It provides no guarantee about changes to the contents of a record. A modified collection needs a fresh snapshot for consistent reads.

The [verification notes](verification.md) describe the recorded TaskNotes comparison and the limits of matching Obsidian.

## Applying host tag observations

The source scanner can prove many tag lists, including tags in frontmatter and simple Markdown. It also recognizes cases where a spelling might be hidden by inline syntax or a block. It can still rule out a tag that never appears. A positive match in an uncertain list may need an observation from the host.

If a host has Obsidian’s exact body and frontmatter tags for the same revision, it can pass the deduplicated list in native order. For example, suppose the complete note is `Sure #known and **#maybe**` and the host observed both tags.

```js
const path = 'Notes/A.md'
const { revision } = await db.read(path)
const observations = {
  [path]: { tag_capture: { revision, tags: ['#known', '#maybe'] } }
}
const result = await db.executeBase('Views/Pick.base', { observations })
```

The revision covers the entire note, including its line endings. Use the revision from the snapshot the host parsed. Reusing the old tags with a newly read revision defeats the freshness check. A missing or changed source, a duplicate, an unknown spelling or a missing proven tag rejects the request. An exact source-only list must match in full. These checks protect against stale observations. The host is responsible for resolving ambiguous candidates. The engine never writes the observations to disk.

## Groups without a shared collation

The default `group_order: 'view'` sorts group keys in the direction declared by the view. Mixed types such as empty lists and strings can lack a shared ordering. A host that only needs the partition can pass `group_order: 'first_seen'`. This emits groups in the order their first row occurs after filtering and sorting. It preserves typed equality, link resolution, the original row sort, group summaries and whole-view group ordinals across pages. For example, `[[P]]` and `[[folder/P|alias]]` share one group when they resolve to the same file.

## Read part of the board

```sh
build/mdbase -C examples/bases base Views/Projects.base \
  --offset 1 --limit 2 --row-properties title,hours \
  --property-types '{"due":"date","scheduled":"date"}'
```

```js
const page = db.executeBase(view.path, {
  property_types: {due:'date', scheduled:'date'},
  window: {offset:1, limit:2},
  row_properties: ['title','hours']
});
```

The page has two entries, Invite speaker and Book travel. Each of these fields answers a different question.

- `matched` counts all records that pass the filter. Summaries include this entire set.
- `window.total_rows` counts the records available after the saved view's own limit. `window.request` echoes the requested zero-based offset and count. The count is between 1 and 65,536. An offset beyond the last row produces an empty page.
- `rows` follows global sort order. Within each visible group, `groups[i].rows` contains indices into the returned page.
- `window.groups[i]` gives that group's zero-based `ordinal` in the entire limited view, its `total_rows` and the original position of each returned member in `row_ordinals`. A group with no visible members is omitted from both arrays.
- `row_properties` is optional. Entry `i` gives the catalog `types` of `rows[i]` and the requested effective `properties`, including path fields and defaults. Missing keys are omitted. Stored nulls remain null. An empty list requests type membership only. Request at most 128 unique nonempty property names, 256 bytes each and 16 KiB combined.

The engine evaluates membership, sort keys, grouping and summaries over one snapshot. A window evaluates display columns only for the selected rows. Each call is independent. Keep the same snapshot, input observations and clock to avoid drift across pages.

### Moving through an open collection

A session retains one [paged view](../src/bases_pages.blood). Pages share the full ordered list of record positions, group membership and summary values. A later page reads display cells and requested properties for its own rows from the current session. When a group spans many pages, a binary search finds its first visible member.

```js
const page = await session.executeBase('Views/Projects.base', {
  property_types: {due:'date', scheduled:'date'},
  window: {offset:1, limit:2},
  'x-blood-index': true
});
console.log(page['x-blood-index']); // build, reuse or refresh
```

`build` indicates a new scan. `reuse` means the existing order was sufficient. `refresh` means the engine evaluated the changed records, then updated the saved order, groups and summaries. The diagnostic is optional. It appears only for windowed session reads. A stateless read always evaluates the snapshot from scratch.

The view path and index, property hints, captured inventory, observations, zone and any budget overrides must match. Clock-dependent expressions and summaries also require the same instant. Use an explicit `clock` or `now_ms` across pages if that instant matters. Cancellation, view revision and page arguments are checked on every call. Reuse charges the same work and allocation estimates as the original scan, followed by display costs for the requested page.

A key larger than 256 KiB encoded as JSON, or a request with over 256 observation entries, skips retention. An [edit refresh](../src/bases_refresh.blood) requires at most 65,536 records, exact tag extraction, default budgets, at least 2 million steps remaining and at most 64 MiB charged before ordering. It handles up to 64 pending positions. A changed view definition, record ID field or catalog forces a rebuild. If a refresh encounters an error or loses its budget margin the engine performs a fresh scan to determine the result.

For record-only additions, deletions and renames, the [inventory update](../src/bases_inventory.blood) preserves path order independently of storage order. It removes old sort entries, merges new paths and reevaluates rows whose membership, grouping, sorting or summaries depended on resolving a link. This includes unresolved links whose target has just appeared. Display values are always rendered against the current index. A changed path set with explicit `inventory_order`, host observations or too many affected links triggers a new scan.

When each sort column contains one compatible scalar type plus optional nulls, the [incremental sorter](../src/bases_incremental.blood) removes edited records and inserts changed matches by binary search. When a changed note has the same keys, group, membership and summary inputs, the engine keeps the entire order and reads the visible text and revision from the new snapshot. The original inventory slot breaks ties even when edits arrive in another order. A conservative work estimate covers the comparisons a complete stable sort could need. If that estimate could cause a refusal, the engine measures the full path before returning an error. Lists, links and mixed keys use the full comparator. [Group positions](../src/bases_groups.blood) remain integers until the engine serializes visible rows. Unchanged cards can reuse a group identity, with its visible key chosen from the first surviving member in the new order.

### Limits

A window or complete App Bases query can visit up to 65,536 records subject to work, source and allocation limits. The local folder host still caps its input at 50,000 files and 64 MiB. The collection meter allows up to 64 million steps and an estimated 128 MiB of retained data. Evaluating a row has a separate 2 million step and 1 MiB allowance. Temporary formula values are discarded between rows. Their evaluation steps and any retained sort keys, groups or inputs count toward the whole request. Actual peak process memory includes the session, source and catalog. Summaries have a separate 1,000-row limit. Unwindowed queries outside the app API and the original replay evaluator keep their lower work budgets.

TaskNotes first requests 200 rows, then replaces the preview with a single complete execution. The complete request uses the same per-source work limits and retained-data accounting as the preview. It returns no window metadata. A 401-row integration test with 17 projected properties per task checks that the preview agrees with the beginning of the replacement, including typed cells and record IDs. The two reads are independent snapshots. Edits between them can change membership or ordering.
