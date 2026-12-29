# Architecture and limits

## Boundary

All database decisions in the engine run in Blood. A host owns storage, time, entropy and authentication. The replay and session operations have no ambient directory or network access. The Node and native CLIs read snapshots and call the same operation runner as the browser. Both local hosts implement the same version 2 journal. The [Blood directory adapter](../src/directory.blood) and [writer](../src/journal_commit.blood) use explicit filesystem effects. Only the test executable adds a layer to interrupt those operations. The optional Rust executable in `build/` is only a reference for tests.

The low-level replay format is UTF-8. Each nonblank line is an independent object. Lines starting with `#` are ignored. The outer response has `entries`, `rejected`, `digest` and `results`. The digest covers the exact serialized results and is useful for byte-for-byte comparison. It provides no authentication. A rejected envelope and a validly executed operation that reports an application error are different outcomes.

```json
{"op":"collection","files":{"a.md":"---\nowner: Ada\n---\nText\n"},"operations":[{"op":"update","path":"a.md","patch":{"owner":"Grace"}},{"op":"read","path":"a.md"}]}
```

Within a `collection` request, subsequent operations see previous successful mutations. The collection result includes `results` and `changes`. Changes contain full file replacements and null tombstones. The low-level interface exposes successful changes even when a later operation fails. A `batch` is atomic by default and has explicit `dry_run` and `allow_partial` options. The higher-level JS host commits a plan only if it is entirely valid. To intentionally use partial batch results, inspect the low-level output and choose an explicit commit policy.

For deterministic writes, inject a `clock` (ISO 8601 instant or an object with `instant`) and `seed` (32 bytes as 64 hex characters). Use fresh entropy for independent production-like writes. Explicit seeds in examples and tests serve reproducibility. The calendar tables and Unicode data are compiled into both targets.

### WebAssembly

`build/mdbase.wasm` targets `wasm32-unknown-unknown`. It exports its own memory. [lib/wasm.mjs](../lib/wasm.mjs) verifies that the module has no imports, calls initializers, allocates aligned buffers and frees them even on errors. A caller using `mdbase_replay(inputPtr, inputLen, outputPtr, capacity)` gets the required output length. Reissue the deterministic call with a larger buffer if necessary. A zero length signals invalid UTF-8. Memory growth invalidates any previously acquired JavaScript views.

In a session, [records](../src/record.blood) own their original bytes and a parsed mapping. Path-derived values and read defaults borrow that mapping until a rule needs an overlay. An edit reparses only its target to recover exact YAML formatting. A saved view borrows indexed frontmatter as it evaluates each row.

The [JavaScript session adapter](../lib/session.mjs) also helps V8 avoid repeated garbage collections as [Blood 0.0.26 grows the heap](https://github.com/anomalyco/blood/blob/v0.0.26/compiler/llvm/runtime/wasm.blood#L32-L49). From 2,048 files across live opening snapshots it requests 4 MiB plus 6 KiB per file, rounded up to a page, capped at 320 MiB. Small snapshots use normal growth. If the hint is refused, allocation falls back to the runtime. The estimate is made once per open. Edits, unusual documents and concurrent requests may require more memory. Closing a session releases its allocations for reuse. Create a new module instance to reset the high-water mark. Raw ABI callers choose their own reservation.

## Read and write paths

1. [collection.blood](../src/collection.blood) builds a catalog from `mdbase.yaml`, types and data contracts. A real configuration file requires `spec_version: "0.3.0"`. In memory, the engine also accepts a partial settings object for hosts constructing their own snapshots.
2. [record.blood](../src/record.blood) separates the original source, parsed fields, persisted values including path-derived fields, and effective values including read defaults. Reads include document and body revision tokens. A read default by itself doesn't dirty a file.
3. [query_plan.blood](../src/query_plan.blood) prepares CEL expressions and orders projection dependencies. [query.blood](../src/query.blood) filters rows and computes sort keys. Grouping and summaries run before offset and limit. The grouped profile bounds metadata, including a 1,000-row limit.
4. [write_draft.blood](../src/write_draft.blood) and [write.blood](../src/write.blood) stage mutations. [references.blood](../src/references.blood) resolves references against the old and new snapshots and can rewrite affected links on a rename. The writer preserves surrounding Markdown and reuses untouched source slices when possible. Formatting of replaced values can change.
5. [inspect.blood](../src/inspect.blood) builds record, uniqueness and reference indexes for bulk validation. A stateless invocation pays snapshot transfer and parsing costs on each call. [Sessions](sessions.md) keep the same indexes alive across commands. A content-only update refreshes the affected records, ID lookup and unique values. [File deltas](../src/inventory.blood) keep parsed records through insertions, removals and moves, and translate positional indexes in place. Changes to catalog inputs, collection boundaries or collision groups rebuild the index. An ordinary single-record edit that preserves path, type and ID can be checked against the existing index before changing any state.

### Floating date-times

[Temporal typing](../src/temporal.blood) follows schema properties, array items, local references and date-time-only unions. It intersects accepted formats across matched types. An untyped time or a union with a date branch remains a string. Dates sort using a separate date hint. A floating date-time resolves using the collection's `settings.timezone`, even when the query supplies a different clock zone. Ambiguous times use the earlier instant. Times in a gap advance by the gap length. CEL timestamps retain the first nine fractional digits. Direct field selection preserves the original spelling.

Without a collection zone, the floating value remains text and validation reports `timezone_required` at warn or error level. Blood checks configured names against its embedded timezone table. An unknown but plausible name such as `Unknown/Missing` fails configuration here. The pinned Rust config parser checks the shape of a name before zone lookup.

### Saved views

A named mdbase view and a `.base` document have different grammars. The [Bases adapter](../src/bases_collection.blood) discovers a registered `obsidian.base` data contract, selects the requested view, and executes its supported subset. [examples/bases](../examples/bases) includes the catalog and example sources. Hosts pass a property type map, a clock and a time zone when needed. A directory of arbitrary `.base` files on its own does not install that contract. An unavailable cell and a refusal to run a construct are distinct from an ordinary null value. No Obsidian process is required at runtime.

### Other entry points

- [Contract records](contracts.md) resolve an exact contract version and one implementing type. Reads expose the schema-checked projection. Mapped writes preserve unmentioned local siblings and use the record planner, with a second projection after lifecycle processing.
- [Catalog edits](resources.md) stage complete resource documents. The engine checks revisions, loads the final registry and classifies paths against the old and new catalogs. Registered contract references and managed schemas have separate status from ordinary JSON files.
- [Legacy collection migration](migration.md) has a separate `migration` entry point. It resolves inheritance, audits every proposed target record and prepares a reversible change set. Disk hosts verify the re-opened directory before marking the journal committed.
- `collection` handles validation, reads and writes, query and view execution, type packs, setup assessment and apply, contract projections, dry-run type migration, and document validation. The dispatch list lives in [collection.blood](../src/collection.blood).
- [`record_history`](history.md) applies an ordered stream of API edits and external observations to a checkpoint. The [typed planner](../src/plan_record.blood) runs the full request checks before changing a holder. [Updates](../src/plan_update.blood) merge the supplied field versions, then apply list operations, body edits, lifecycle and path policies. [Full-document changes](../src/plan_document.blood) project changes to fields stored in paths before the three-way merge. It tracks record IDs, tombstones, old path keys and conflict sides. [Resource planning](../src/plan_resources.blood) classifies paths against the initial and final registries and reloads the effective definitions at intervening record edits. [File operations](files.md) share that ID namespace and add attachment metadata, inclusion settings, explicit kind changes and restoration notes. `history_log` produces or verifies a complete archive. The separate [editor API](editor.md) validates local saves and rejects unresolved conflicts.
- [Indexed sessions](indexed.md) give the Node and Python hosts an optional, private SQLite projection. Blood chooses columns, encodes fields, emits parameterized SQL, requires proof of coverage and checks hydrated records. All writes still go through the resident collection. A failed index becomes unavailable and ordinary queries continue.
- [Durable history](store.md) is an optional Node host for the same planner. It keeps a keyed SQLite log, receipts, conflict index and restart checkpoint. An optimistic writer prepares in a private session, checks the version and publishes the batch atomically. History storage uses a separate file from a Markdown directory.
- `runtime` runs workflow transitions with state and contextual inputs. [lib/runtime.mjs](../lib/runtime.mjs) uses a SQLite transaction per state change. A handler can perform external I/O only after the dispatch decision is committed. Recovered non-idempotent dispatches can remain indeterminate. This host does not supply a worker service or an external provider.
- `bridge` evaluates interop commands against a set of host-supplied clients and permission decisions. Do not accept permission assertions or serialized state directly from an untrusted client.
- Primitive document, path, CEL, regex, merge, and Bases operations are available through [replay.blood](../src/replay.blood). The [core operation log](../fixtures/core.log) contains small examples.

## Current limits

- Use a trusted, local, UTF-8 collection. The directory host skips symlinks, hidden paths and dependency directories. It scans Markdown, JSON, Bases, configured record extensions, root configuration and lock files and UTF-8 files in the type and contract folders. The default caps are 50,000 files and 64 MiB of source. Native stdin accepts up to 128 MiB of encoded requests. Serialized requests can be larger than the files they contain.
- Each local writer uses a directory lock, byte comparisons, backups and exclusive installation of files. A non-cooperating editor can race a commit. Multiple file changes are visible incrementally. After a crash, use the [recovery procedure](recovery.md) on the same machine. Preserve the journal until the contents have been reconciled.
- Parsing, matching, CEL evaluation, schema validation and Bases execution implement the mdbase profiles. There are explicit limits on recursion, expression work and result size in individual paths. The implementation has no global CPU or memory quota. Run hostile workloads in an isolated host with appropriate limits.
- A successful fixture run covers the inputs and assertions in that corpus. It does not establish equivalence for all inputs, general YAML or JSON Schema compliance, memory safety, formal correctness or production readiness. See [verification](verification.md).
