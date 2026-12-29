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
