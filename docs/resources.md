# Edit collection definitions

The configuration, type and contract definitions, schema files and install receipts are [catalog resources](../src/resources.blood). Changing one can affect many records without changing a single note on disk.

## Inspect the catalog and add a type

`catalog` reports active types, contract definitions and the exact versions and digests selected for each implementation. `config_valid` refers to `mdbase.yaml`. `valid` also checks the loaded definitions. An error in one definition leaves the remaining types available for inspection. A session rejects an invalid replacement and keeps its previous snapshot.

```sh
build/mdbase -C examples/contracts catalog
build/mdbase -C examples/tasks type task

notes=$(mktemp -d build/notes.XXXXXXXX)
cp examples/tasks/mdbase.yaml "$notes/"
build/mdbase -C "$notes" type-path examples/tasks/_types/task.md
build/mdbase -C "$notes" create-type examples/tasks/_types/task.md
build/mdbase -C "$notes" create-type examples/tasks/_types/task.md --apply
```

`type-path` checks the frontmatter, name and destination. It derives `<types_folder>/<name>.md` from the current catalog. `create-type` additionally stages the whole file, validates its schema, match conditions, write rules and contract declarations, and refuses to overwrite an existing resource. A type name differing only by Unicode case collides with the original. A new type needing a new schema or contract should use the batch operation below.

Both commands accept `-` to read the document from stdin. The corresponding operations are `new_type_file` and `create_type`, each with `doc` containing the entire Markdown source. Set `dry_run: true` to validate a creation without updating an in-memory snapshot. JS exposes `inspectCatalog()`, `newTypeFile(doc)` and `createType(doc, options)`. Python exposes `inspect_catalog()`, `new_type_file(doc)` and `create_type(doc, dry_run=False)`.

## Inspect or replace one file

Both CLIs accept these commands. Replace `build/mdbase` with `node bin/mdbase-blood.mjs` to use the Node host.

```sh
build/mdbase -C examples/tasks resources
build/mdbase -C examples/tasks resource _types/task.md
```

The list contains paths, kinds, byte counts and source revisions. Reading one resource also returns its complete `document`. Supply the revision to condition a replacement or deletion on the source you read.

```sh
build/mdbase -C notes put-resource _types/task.md edited.md --if-revision "$REVISION"
build/mdbase -C notes put-resource _types/new.md new.md --create-only
build/mdbase -C notes delete-resource _types/task.md --if-revision "$REVISION"
```

Use `-` as the input filename for UTF-8 stdin. Edits are previews. Add `--apply` on a disposable copy to install the proposed changes through the [journal](recovery.md). Create-only and a revision are mutually exclusive. Omitting both permits replacement.

## Change related resources together

This example installs a type and the local JSON Schema it references. The first write would fail by itself. A resource batch validates the complete proposed catalog.

```js
import {openSession} from './lib/node.mjs';

const db = await openSession({'notes.md':'---\ntype: memo\n---\nHello\n'});
try {
  const path = '_types/memo.md';
  const definition = '---\nkind: mdbase.type\nname: memo\nversion: 1\n' +
    'schema: {dialect: json-schema-2020-12, ref: memo.json}\n' +
    'collection: {read_defaults: {status: draft}}\n---\n';
  const edits = [
    {op:'resource_put', path, doc:definition, must_not_exist:true},
    {op:'resource_put', path:'_types/memo.json', doc:'{"type":"object"}', must_not_exist:true}
  ];
  const preview = await db.plan({op:'resource_batch',operations:edits});
  if (!preview.valid) throw Error('Cannot install these definitions');
  const receipt = await db.editResources(edits);
  console.log(receipt.catalog.types);
  console.log((await db.read('notes.md')).effective_frontmatter.status); // draft
  const current = await db.readResource(path);
  await db.putResource(path, definition.replace('draft','open'), {base_revision:current.revision});
  console.log((await db.read('notes.md')).effective_frontmatter.status); // open
} finally {
  await db.close();
}
```

`Collection` has synchronous versions of the same methods. A [Python session](embedding.md) provides `list_resources`, `read_resource`, `put_resource`, `delete_resource` and `edit_resources`. For JSON, submit `list_resources`, `read_resource`, `resource_put`, `resource_delete` or `resource_batch`. The CLI command `run -` accepts these operations on stdin.

Each edit names a single path. A `resource_put` carries `doc` and optionally `must_not_exist: true` or `base_revision`. A `resource_delete` accepts `base_revision`. Deleting an absent resource with no precondition succeeds without a change. The batch accepts 1–1,000 edits with distinct normalized paths. The receipt includes `changed`, `previous_revision` for an existing file and `revision` for the proposed source. `dry_run` on the batch returns the proposed catalog and receipts. Use `plan` to inspect the source changes as well.

Use one `resource_batch` for each set of dependent definitions. A list passed to `run` executes sequentially, so an individual valid resource edit takes effect before the next operation in the draft. In a session or the JS host an invalid later operation prevents the whole commit. A successful edit rebuilds indexes from the new file classification. If record extensions or definition folders change on disk, reopen the directory to include newly discoverable files. Check existing notes separately with `validate`. A loadable catalog can still reject a particular note.

## Which files qualify

- The root `mdbase.yaml`, `mdbase.lock.yaml` and `mdbase.provisions.yaml`.
- UTF-8 files under the configured type or contract folder. The defaults are `_types` and `_contracts`.
- Managed schemas in the pack lock and local schema paths resolved by successfully registered contracts. A JSON extension alone does not grant permission to edit a file. A type reference alone does not grant it either.

A batch can retire old paths and introduce paths recognized by the final registry. An existing note or ordinary file cannot be silently replaced through a change of folder. Replacing a previously unowned JSON asset during registration requires its explicit base revision. The local hosts enforce portable path checks and collection boundaries, and read only the supported file classes in [the directory profile](architecture.md#current-limits). Use JSON files for schemas outside the definition folders. These APIs do not upgrade a type pack or regenerate managed receipts for you. Use the pack or setup planner for those operations.
