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

## Equal sort keys

A stable sort preserves the inventory order of rows with equal keys. The local directory adapter uses the record paths in lexical order. A host with its own captured order can pass `inventory_order`, an array of every record path exactly once. A replica with stable record IDs can provide the paths in record ID order. Include filtered records and the `.base` records themselves. Omit configuration, schemas, types and contracts. Use `db.query({select:['file.path']}).results.map(row => row.path)` to inspect the inventory in the example.

Each request checks for missing, unexpected and duplicate paths. An older capture with the wrong set of paths fails with `view_tie_order_not_captured`. The array specifies ordering only. It provides no guarantee about changes to the contents of a record. A modified collection needs a fresh snapshot for consistent reads.

The [verification notes](verification.md) describe the recorded TaskNotes comparison and the limits of matching Obsidian.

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

A window can visit up to 65,536 records subject to work, source and allocation limits. The local folder host still caps its input at 50,000 files and 64 MiB. The window meter allows up to 64 million steps and an estimated 128 MiB of retained data. Evaluating a row has a separate 2 million step and 1 MiB allowance. Temporary formula values are discarded between rows. Their evaluation steps and any retained sort keys, groups or inputs count toward the whole request. Actual peak process memory includes the session, source and catalog. Summaries have a separate 1,000-row limit. Ordinary unwindowed calls and the original replay evaluator keep their lower work budgets.
