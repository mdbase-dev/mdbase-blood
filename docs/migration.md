# Upgrade a legacy collection

`migrate` reads a complete v0.2.x collection, including all the type definitions and the records governed by their proposed v0.3.0 replacements. It returns a report and a unified diff. A successful analysis makes no changes. An approved upgrade writes configuration and type files, a permanent backup, and a TaskNotes contract if needed. It leaves the records alone.

Use a quiet, disposable copy on a local POSIX filesystem and keep a separate backup. Start with the [example library](../examples/legacy). It has a custom definitions folder, an author and a book in an `.mdx` file.

```sh
make native
d=$(mktemp -d "$PWD/build/migration-XXXXXXXX")
cp -R examples/legacy "$d/library"
db="$PWD/build/mdbase"
"$db" -C "$d/library" migrate >"$d/review.json"
"$db" -C "$d/library" migrate --diff
```

Keep the review outside the collection. A review in a file discovered by the collection scanner will change its fingerprint. Inspect the report, especially `valid`, `report.diagnostics`, `report.types`, `report.unsupported`, `report.warnings` and `report.incompatible_records`. The diff may contain private definitions and documentation. Treat reviews and backups as sensitive files.

```sh
# Preview every proposed write, including the manifest.
"$db" -C "$d/library" migrate --review "$d/review.json"

# After review, authorize exactly those replacements.
"$db" -C "$d/library" migrate --review "$d/review.json" --apply
"$db" -C "$d/library" validate
"$db" -C "$d/library" read 'Reading/The Waves.mdx'
```

The book has an effective `status` of `unread`. Its original frontmatter still omits the field. At this point a new book can use the generated UUID and timestamp rules.

## Random ID generators

The v0.2 generator `{random: 8}` produces short alphanumeric IDs. Connect has no identical lifecycle provider. Analysis blocks a migration that would discard that rule. If the application accepts a different format for future IDs, preview the replacement explicitly.

```sh
"$db" -C "$d/library" migrate --replace-random uuid > "$d/review.json"
"$db" -C "$d/library" migrate --replace-random uuid --review "$d/review.json" --diff
```

Use the same option for `--apply`. Choose `ulid` for a ULID instead. Inspect each `random_generator_replaced` warning, including fields inherited from a parent. This option applies to all eligible legacy random fields. It refuses malformed lengths, non-string declarations and constraints such as a regular expression or maximum length. Pre-existing IDs and explicitly supplied values survive. External systems might still assume an eight-character ID.

In JavaScript pass `{replace_random: 'uuid'}` and in Python pass `replace_random="uuid"`. Omit the option for restoration. Backup version 2 records the selected provider and uses the nullable schema rules. Restore still reconstructs version 1 with the earlier rules.

## Guarantees and limits

- The same input yields the same report. The approval binds the source, the staged snapshot, the resulting catalog, the backup location and its exact SHA-256 revision. This catches accidental drift. A digest is not a signature. Only use a review you trust.
- Analysis requires `spec_version: 0.2.x` with an actual patch version. Ambiguous and already upgraded sources fail. Ordinary v0.3 mutations remain unavailable on a legacy source.
- Analysis checks the proposed catalog and all discovered target records, including uniqueness and links. Existing incompatible records block the upgrade even if the collection ordinarily allows invalid writes with warnings. There is no partial mode.
- Apply rebuilds the plan against current files and checks the approval. Replacing the proposed file map in the approval has no effect. The writer checks the snapshot again after acquiring its journal. Before marking a transaction committed, it reopens the directory and checks the exact expected snapshot and validation results. A discrepancy invokes rollback.
- The host limits in [native.md](native.md#filesystem-scope) apply. The migrator also caps the input to 256 type files and 8 MiB of configuration and type text. The expanded type YAML, generated definitions and manifest each have a 16 MiB budget. A preview with large generated files can exceed a host budget. A failed transaction can require [recovery](recovery.md).

## Rehearse a whole collection

After `make oracle`, run `MDBASE_TEST_VAULT=../mdbase-test-vault make test-vault` with the synthetic vault generated from seed `20260224`. The [integration test](../scripts/test-vault.mjs) never calls the disk writer. It verifies the blocked conversion, approves the UUID variant in memory, compares native and WASM plans and checks the bytes of every file on restoration. The 10,000 notes cover 15 categories, including 4,200 tasks. The catalog has 17 definitions. Sixteen inherit or declare the same short ID rule.

It then compares 42 operations on the converted collection with Connect. These cover all 15 category counts, link predicates, grouping, nested properties, time and date comparisons, read, validation and two writes. A new task receives a UUID. The test checks the note bytes after edits and revisits the indexes after each update. It also checks that 12 ID lookups evaluate at most one record each after selecting candidates. Building the first field index still scans the inventory.

## Restore

```sh
"$db" -C "$d/library" restore-migration --review "$d/review.json" --diff
"$db" -C "$d/library" restore-migration --review "$d/review.json" --apply
```

The backup lives at `<types_folder>/migration-backups/<sha256>.json`. It records paths and exact previous bytes with hashes for both versions. A newly supplied contract has a null before-image. The host installs and verifies a new backup first. A byte-identical backup left by a previous restore can be reused.

Restoration checks the review, manifest and current catalog, re-runs conversion on the archived originals and checks every proposed replacement against the installed files. Any changed type or configuration blocks restore. The catalog fingerprint includes other resources such as JSON files. Ordinary note edits made after migration survive restore, even if those edits use features unavailable in a v0.2 client. The restored source is checked for the expected bytes and version. Blood has no v0.2 validation engine.

Keep the review as long as you may need to undo the migration. Restore deliberately retains the backup. A newly created contract directory can remain empty. Use `recover` to inspect an interrupted transaction before attempting a new operation. The shared native and Node [journal](recovery.md) is separate from the permanent manifest.

## What gets converted

- Type inheritance becomes explicit fields. Child field replacements override entire declarations. Strictness comes from the nearest explicit declaration or the collection default. The report lists ancestors. Future parent edits do not propagate. `strict: warn` becomes permissive with a warning.
- Schema constraints include object members, list item uniqueness, enums, required fields, numeric bounds and dates. Scalar uniqueness becomes a collection rule. An unconstrained link gets no `target_type` restriction. A declared target and existence policy are carried over.
- Optional fields allow an explicit null as well as omission. Only omission activates a read default. Required fields and list elements keep their own constraints, including nested object fields.
- Static field defaults are represented in the schema and in `collection.read_defaults`. Supported generators include UUID, ULID, time, copy and slug actions. A missing-value guard preserves user input except for `now_on_write`. Sequences, computed fields, unsupported transforms, malformed declarations and incompatible options require review.
- Legacy metadata is kept at its original key path within `x-legacy-v0.2`. Review preserved annotations before relying on behavior specific to another tool. Formatting and comments can change in regenerated YAML. Type Markdown bodies are preserved byte for byte. A byte order mark in the configuration is saved in the backup and removed with a warning from the target for compatibility with Connect.
- TaskNotes roles require the exact local `tasknotes.task` record contract. Pass `--task-contract PATH` during analysis and again for the forward preview and apply. A different pre-existing contract blocks installation. Restore uses the installed contract. This operation migrates the legacy type grammar. Use the [pack installer](packs.md) to upgrade an existing v0.3 pack.

## Programmatic use

```js
import { loadEngine, openDirectory } from 'mdbase-blood/node'
const engine = await loadEngine('wasm')
const db = openDirectory(engine, directory)
const review = db.migration()
if (!review.valid) throw Error(JSON.stringify(review.report ?? review.error))
console.log(review.diff)

// After the caller approves the review
const proposal = db.migration({ mode: 'apply', review })
if (!proposal.valid) throw Error(JSON.stringify(proposal.error))
const writtenPaths = proposal.apply()
```

`migrationPlan(engine, files, options)` in JavaScript and `library.migration(files, mode="apply", review=review)` in Python are pure planners. Use `mode: 'restore'` for an inverse plan. In-memory callers own persistence. The separate `migrate_type` collection operation remains a single-definition dry run.

Run `make legacy` with the Connect oracle built and a local mdbase-spec checkout available at `../mdbase-spec` or `MDBASE_SPEC`. It migrates and restores the actual v0.2.1 specification, checks both official example collections and runs 128 generated cases. See [verification](verification.md).
