# Install and upgrade type packs

A local pack directory contains `mdbase-pack.yaml` plus its declared source documents. The [reading list](../examples/packs/reading) has two releases. The first adds a `book` type and an `unread` default. The second extends the schema with `pages` and `finished`.

## Review a change

Use a disposable collection. These examples use `jq` to display the plan and capture its digest. The two CLIs are interchangeable.

```sh
mkdir -p build/books
printf 'spec_version: "0.3.0"\n' > build/books/mdbase.yaml
target=build/books
pack=examples/packs/reading/v1
build/mdbase -C "$target" assess-pack "$pack" > build/review.json
jq '{pack,status,applicable,resources,staged_catalog,issues}' build/review.json
digest=$(jq -er '.assessment_digest' build/review.json)
node bin/mdbase-blood.mjs -C "$target" apply-pack "$pack" --assessment-digest "$digest"
```

Inspect the proposed type and lock document in `changes`. To commit that plan, pass the same digest and add `--apply`.

```sh
build/mdbase -C "$target" apply-pack "$pack" --assessment-digest "$digest" --apply
build/mdbase -C "$target" create Book.md '{"type":"book","title":"The Waves"}' --apply
build/mdbase -C "$target" read Book.md
```

Edit `build/books/_types/book.md`, for example by adding a paragraph after the frontmatter. Switch `pack` to `examples/packs/reading/v2` and repeat the assessment, preview and apply steps with the **new** digest. Inspect the local paragraph and the two new properties. Installing the same pack again leaves an up-to-date collection unchanged.

The pack manifest describes publisher-owned `managed` files and locally editable `seed` files. An upgrade can perform a three-way merge using a declared baseline and the current document. The lock records each publisher revision and any known seed origin. Unresolvable differences can require an explicit decision.

## Make an explicit choice

Supply the same options to assessment and application. All mappings use collection-relative paths.

| Option | Effect |
| --- | --- |
| `--installed-by org.example.library` | Identify the installer in the initial receipt. The default is `dev.mdbase.blood`. |
| `--target-overrides '{"_types/book.md":"_types/reading.md"}'` | Redirect a declared target. A moved seed can leave its previous copy in place. |
| `--preserve-seed-targets '["_types/book.md"]'` | Leave the resolved seed alone, including an intentionally absent file. |
| `--adopt '{"_types/book.md":"sha256:…"}'` | Authorize replacing that exact live revision. Review its contents before granting this. |
| `--allow-downgrade` | Permit an earlier version. Managed edits and seed conflicts still need review. |

The assessment digest binds the pack, sources, baselines, touched file revisions, receipt, lock and choices. It is an optimistic concurrency check. Anyone who can see the inputs can calculate the digest. Permission to write remains with the caller. A stale review returns `concurrent_modification`. Assess the new input and review the differences again.

Check both `applicable` and `staged_catalog.valid`. Connect's public pack planner can accept a move that leaves two definitions of a type. Blood exposes this decision and includes the complete proposed catalog. The directory writers reject an invalid staged catalog. The [journal](recovery.md) compares the collection snapshot again before committing changes.

## Use a session

```js
import {loadEngine, loadTypePack, openSession} from 'mdbase-blood/node';
const engine = await loadEngine();
const pack = loadTypePack(engine, 'examples/packs/reading/v1');
const db = await openSession({'mdbase.yaml':'spec_version: "0.3.0"\n'});
try {
  const review = await db.assessTypePack(pack);
  if (review.applicable && review.staged_catalog.valid) {
    const preview = await db.applyTypePack(pack,review.assessment_digest,{dry_run:true});
    console.log(preview.actions,preview.lock_digest);
  }
} finally {
  await db.close();
}
```

For an in-memory application, omit `dry_run` after review. `Collection` uses the same methods synchronously. In a browser supply `{pack:'mdbase-pack.yaml', assets}` with a mapping from relative names to exact UTF-8 strings. Python sessions accept `db.assess_type_pack(assets)` and `db.apply_type_pack(assets, digest)`. The raw operations are `assess_type_pack` and `apply_type_pack`. See the [integration tests](../test/packs.test.mjs) and [Python example](../test/test_embedding.py).

The local directory loaders read only declared regular files, up to 50,000 files and 64 MiB including the manifest. They reject hidden components, links beneath the pack root, nested collections and nonportable paths. Preserve BOMs, newlines and final line breaks when providing source text. The sources must match the manifest. Load only trusted local folders and avoid concurrent edits to the pack tree.
