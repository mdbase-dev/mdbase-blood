# Set up a local collection

An app can declare which record extensions and configuration values it needs, then supply [type packs](packs.md) to implement its contracts. Blood can assess the declaration, show a proposed installation and apply it in one [journaled transaction](recovery.md). All commands run locally. Use a copy while testing.

## Try a reading room

From the repository root, create a collection with one existing saved view. The [example declaration](../examples/setup/reading.json) includes the book type and the metadata for Obsidian Bases. The [starter notes](../examples/setup/starters.json) are a separate input.

```sh
make all
demo=$(mktemp -d "$PWD/build/library-XXXXXXXX")
mkdir "$demo/books"
cp examples/setup/Library.base "$demo/books/"
app=examples/setup/reading.json
notes=examples/setup/starters.json

build/mdbase -C "$demo/books" assess-setup "$app" --records "$notes" > "$demo/review.json"
cat "$demo/review.json"
build/mdbase -C "$demo/books" apply-setup "$app" --records "$notes" --review "$demo/review.json"
```

Keep the review outside the collection. A JSON file inside the collection can itself change the snapshot. The preview lists eight writes, including two books and the receipts. The existing `Library.base` is admitted as a record without changing its bytes. Inspect the proposed documents before continuing.

```sh
build/mdbase -C "$demo/books" apply-setup "$app" --records "$notes" --review "$demo/review.json" --apply
build/mdbase -C "$demo/books" base Library.base 0
build/mdbase -C "$demo/books" read 'Books/The Odyssey.md'
build/mdbase -C "$demo/books" assess-setup "$app" --records "$notes"
```

The view lists Homer before Virginia Woolf. The Odyssey inherits `unread` from the type's read defaults. Its file has no `status` field. The second assessment reports `current`. Running setup again leaves the notes alone, even if the reader has changed them.

The CLI in `bin/mdbase-blood.mjs` accepts the same arguments. It runs the WebAssembly engine by default. Either CLI can use a review from the other.

## What to review

- `assess-definitions APP` inspects only resources. It reports `scope: "resources"`, the prospective configuration, pack actions and `resource_changes`. It cannot approve an install.
- `assess-setup APP` considers existing records, prospective record extensions, ordinary files, local pack receipts and optional starters. Inspect `status`, `applicable`, `review`, `operations`, `files`, `records` and `diagnostics`. An assessment can succeed while reporting a conflict.
- `apply-setup APP --review FILE` recomputes the plan from the live collection. It ignores any write instructions added to the review. A mismatch in the collection revision, declared provision, assessment, starter content or lifecycle inputs rejects the request. Only `--apply` writes to a directory.
- When a managed document has local edits, check which paths and revisions appear in `adoptable`. To approve a particular replacement, reassess with `--adopt '{"_types/example.md":"sha256:…"}'` using the real path and full current hash. Review the new plan. An unavailable or stale choice fails. A declaration cannot approve its own replacements.
- Locally owned seeds can be preserved. A removed seed may be offered again when it is needed to implement a missing contract. A recognized TaskNotes plugin layout can be upgraded with exact backups under the configured type folder. Unknown conflicting definitions require a decision.

## Application inputs

Use a JSON app manifest with `manifest_version: 1`, `id`, `requirements` and optional `provisions`. The local projection reads `requirements.configuration`, `provisions.configuration` and `provisions.type_packs`. Every pack provides a manifest and its resource documents. Blood checks the documents against their declared digests. Unsupported provision keys fail. Other app metadata contributes to the local declaration digest. Blood does not fetch referenced URLs, authenticate a publisher, register the app, grant access, or install application code.

A host can also supply a setup declaration with `application_id`, `declaration_digest`, `requirements` and `provisions`. In this form the caller owns the declaration identity and its provenance. The setup request accepts a direct pack provision or an envelope with `provision` and matching `options.installed_by`. This format is useful when another host already has the normalized declaration.

Configuration additions pair a `contains` requirement with a `set_add` provision on `/settings/record_extensions` or an allowed `x-` configuration namespace. Existing data is retained. The planner checks the prospective catalog as a whole, including definitions shared by multiple packs. It records pack state in `mdbase.lock.yaml` and configuration contributions in `mdbase.provisions.yaml`.

Pass the same `--records FILE` at review and apply. Each array item has `path` and `document` and may supply an `id` as a lowercase UUID. The local adapter uses deterministic path-derived observation IDs when replica metadata is absent. Those identifiers are separate from the lifecycle fields persisted in frontmatter. The first review captures the clock and random seed for the starter write. Preserve its `confirmation` object privately until installation finishes. Starter paths must be distinct safe Markdown paths. Occupied paths are skipped, and starters run only when the installation has work. A validation warning can accompany a created note. Invalid frontmatter or a blocked path aborts the plan.

## Host APIs

```js
import {readFileSync} from 'node:fs';
import {openSession} from 'mdbase-blood/node';
const read = name => readFileSync('examples/setup/' + name, 'utf8');
const app = JSON.parse(read('reading.json'));
const records = JSON.parse(read('starters.json'));
const db = await openSession({'Library.base': read('Library.base')}, {backend:'wasm'});
try {
  const review = await db.assessSetup(app, {records});
  if (!review.applicable) throw Error(JSON.stringify(review.review));
  await db.applySetup(app, review, {records, dry_run:true});
  await db.applySetup(app, review, {records});
  console.log((await db.executeBase('Library.base')).rows);
} finally {
  await db.close();
}
```

The synchronous `Collection` API has the same methods. `assessDefinitions(app)` offers a resource-only review. In Python use `db.assess_definitions(app)`, `db.assess_setup(app, records=records)` and `db.apply_setup(app, review, records=records)`. Both APIs update an in-memory snapshot. Directory clients can use `openDirectory(engine, root).plan(...)` with `assess_collection_setup` and `apply_collection_setup`, passing `application` or `setup` and the matching confirmation fields to the latter.

## Limits

The local head is a digest of captured files, resources, ordinary file observations, nested collection boundaries, settings and any supplied seed. It has no Connect sequence number. Directory setup reads UTF-8 sources eligible under either the current or proposed record extensions. Hidden files, symlinks, unrelated extensions and child collection contents stay outside the scan. Normal directory limits and [recovery constraints](recovery.md) still apply.

Review limits include 16 packs, 256 targets, 8 MiB of total pack input, 128 configuration requirements and 128 provisions. Setup will consider up to 256 promotions and 8 MiB of their inspected source. It accepts at most 32 starter records with a combined 256 KiB of path and document text. These are local planning limits. A successful setup confers no server capabilities.
