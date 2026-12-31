# Verification

The [helper comparisons](helpers.md) use the original 0.5.0 JavaScript loader. The published Core 1.3 reference has 13,827 comparisons including 4,126 expected errors. Building the Core 1.4 reference from source gives 13,825 comparisons including 4,120 expected errors. Each compares native and Wasm Blood with its own Rust reference across 13 operations. These totals exclude Vitest and optional app fixtures.

## Offline review

[The SDK tests](../test/sdk/offline-choices.mjs) exercise all five choices, outside edits, stale requests, a second rejection after local submission, live hold notifications and refusal to settle several notes with one answer. All ten cases passed on each engine, including retry after reopening on the other engine. [Mixed checkout tests](../test/mixed-resolve-retry.mjs) added 24 retry cases. Before recording answers, 18 failed. All 24 passed with the new markers. [The checkout tests](../test/native-checkout.mjs) interrupt decisions at 11 boundaries in standalone Blood and 12 in the Node hosts, switching hosts on recovery. All 46 process deaths preserved a single replacement request. The second peer receives the two changed files together in the batch cases. A [separate model replay](models.md#review-of-two-rejected-drafts) checks the 190 review edges on both hosts with 318 process interruptions. These are process interruptions on a local filesystem.

[Submit retries](../test/mixed-submit-retry.mjs) cover a held refusal, superseded changes, a caller with an old version, and outside edits after SQLite commits but before projection. Both hosts previously replaced new editor text on disk with the earlier save. The newer text was only visible in the queued request until exchange. After the change, overlapping text stays on disk and both copies are immediately reviewable. Edits to separate lines still merge.

## Nested links and Core 1.4

The [reference pin](../scripts/connect-version) advances Connect from `ee2e6890` to `70fda8ee` and the Editor SDK from 0.9.138 to 0.9.146. The vendored spec did not change. Performance tables and test counts below are individual runs. Use the commit named beside each run for historical comparisons. The previous SDK and planner pair can be rebuilt at `cde588b`.

All 156 Core tests passed with stock Rust, embedded Blood, native Blood and Wasm Blood. Each ran the five upstream nested-link tests. 121 tests in each suite reached the planner, making the same 18,307 calls. The [engine tests](../src/nested_links.blood) also exercise overlapping selectors, pointer escaping, numeric object keys and malformed subtrees. Run `make planner-tests upstream-planner` after building the engine.

The [SDK comparison](../test/sdk/nested.mjs) changed five references across four selectors, including repeated targets, a relative path and an alias. It checked backlinks, identity and revisions after restart. The three hosts produced identical Markdown, leaving undeclared references and inline code alone. All three reported the same diagnostics, messages, severity, details and concrete pointers for two invalid links. The pinned Rust transport omits outgoing links from a record and has no receipt field for preview rewrites. The SDK therefore shows an empty preview on both Connect builds. Standalone Blood supplies outgoing links and previews all five edits. Use `make sdk-receipt-parity sdk-hybrid` to repeat the comparisons.

## Reproduce a run

The reference is the Rust core in mdbase-connect at `70fda8eee7410ae80b5790860febbe2b2e58edc8`. That checkout vendors [mdbase-spec](https://github.com/mdbase-dev/mdbase-spec/tree/0f10c9eed906adf8312a33e91baa6e51744f6a03) at `0f10c9eed906adf8312a33e91baa6e51744f6a03`. The comparison covers this pinned snapshot. Results may change on newer revisions.

```sh
make setup
make offline
CONNECT=/path/to/mdbase-connect make oracle
make conformance
MDBASE_SPEC=/path/to/mdbase-spec make standalone
```

The optional standalone target extracts [mdbase-spec at 5b01afa](https://github.com/mdbase-dev/mdbase-spec/tree/5b01afa9e0c720e9bf5c57b60c5fd803cf423924) separately. It exercises 504 cases, including 15 additional floating date-time cases and updated checks for the standard runtime pack 0.2.1. The two suites overlap. Their counts should not be added together. This checkout is only needed for the standalone run. It defaults to `../mdbase-spec`. Both source extractors use local Git objects without changing branches.

The offline target runs the Blood checker, linter, unit tests, a local replay comparison and host tests. No reference checkout is needed for that path. The compiler is pinned in [the version file](../.blood-version). The Linux setup here used Clang 23.1.4, which triggers a Blood compiler warning. [The compiler wrapper](../scripts/clang-safe) disables the two vectorization passes on the affected versions. Set `CLANG` to select a different Clang driver.

[build-oracle](../scripts/build-oracle) extracts the pinned source and data under `.reference/` using Git archive. It builds a small test-only executable using `rcargo` if available or Cargo otherwise. The caller's checkout is left on its original branch. No engine process loads the reference binary, fixture data or expected results. To refresh the embedded reference tables intentionally, run `python3 scripts/unicode.py` and `python3 scripts/tzdb.py` against that extraction and inspect the source diff. The current tables are Unicode 17 and tzdb 2026e.

The conformance run needs Node 22.18+, Python 3.10+ with PyYAML and permission to create local SQLite databases and run workers. Runtime fixtures include an actual 16-worker contention test. `MDBASE_TEST_DIR` can point to an existing scratch directory for temporary collections. Detailed results go under `build/`. Do not set `PYTHONOPTIMIZE` when running Python assertions.

## Binary format

`make wire-oracle wire-parity` compares [the Blood decoder](../bindings/wire/cbor.blood) and [encoder](../bindings/wire/cbor_encode.blood) with Connect's `mdbn-wire` at `70fda8eee7410ae80b5790860febbe2b2e58edc8`. Native Blood and Wasm agreed with Rust on 70,420 inputs, including 65,098 rejections. The [test](../scripts/test-wire-codec.mjs) checks the sequence of decoded types, original bytes after re-encoding and exact error variants for all 181 upstream wire fixtures, every zero-, one- and two-byte input and a series of constructed structures, lengths, numeric boundaries and nested maps.

At the `mdb-cbor/1` syntax layer only 12 fixtures are invalid. Other negative cases contain well-formed CBOR with a field or value that violates a specific message schema. This comparison counts them as syntax successes and makes no claim about their acceptance by a typed endpoint. Structure keys are ascending unsigned numbers. User data maps retain insertion order. Floats keep their bits including signed zero. The decoder preserves even a negative CBOR argument beyond the signed range until conversion to an application value. It limits input to 64 MiB, nesting to 128 and values including keys to 524,288. These local budgets can reject larger messages that Rust could decode.

## Direct data commands

The [data CLI checks](data-cli.md#reproduce-the-comparison) exercise the real Connect CLI and daemon with each planner, the standalone Blood executable and disposable folder comparisons. `make data-tests` runs the independent black-box tests without a Connect checkout.

## Connect planner

The [planner experiment](connect-planner.md) runs the original Connect device, compares complete typed decisions, and compiles upstream test suites against the same adapter. It needs the pinned Connect checkout and Rust build tools. The distributed binaries remain independent of Rust.

The native subprocess, embedded library and WASM each matched 20,663 typed decisions in 11,226 histories and 8,058 separate boundary cases. Both comparisons require matching messages as well as structured diagnostics. All 151 selected Core tests and all 464 planner-using replica tests passed with each target. All 24 assignments of three different backends drawn from Rust, native Blood, embedded Blood and WASM matched the Rust-only device results. [Counts and scope](connect-planner.md#what-matched) include the call counts and additional read-failure sweep.

The [runtime harness](connect-planner.md#upstream-runtime-tests) passed 610 upstream tests per target with 11 ignored by Connect. Of the 610, 219 directly called the planner. Each run made 12,073 planner calls. The [linked Wasm build](linked-runtime.md) passed the same 93 SDK tests as the original runtime. Chrome opened a shared OPFS database across engines, including ten unclean restarts and eight additional interruptions around SQLite commits.

## Blood package and editor

[The native package](blood.md) compiles with a second Blood package as its consumer. `make blood-embedding` tests preview ownership, rescan, unobserved writes and the effects on the actual files. The [portable editor tests](../test/editor-actions.test.mjs) run the same source operations through both targets and check the read-only commands on a real directory. The optional `make desktop-client` runs the pinned desktop application’s 29 unit tests and its headless write probe.

## Standalone CEL host

`make cel-host` checks the [standalone API](cel.md) against the pinned mdbase-spec CEL library. The 15 original tests and strict TypeScript module check passed. Each engine also matched 523 independent observations including numbers, typed fields, diagnostic codes, fixed clocks and calendar transitions in six timezones. Diagnostics are compared by phase and code, with no requirement that the text match.

## Portable workflows

`make workflow` runs the [runtime package checks](workflows.md#verification). The seven unchanged package tests pass with the original runtime, with each Blood bridge on its own, and with both the bridge and executor bound to Blood. The independent replay checked 60 observations and 23 provider invocations per engine, plus an intentional difference for action version grants. The example checks two retries, one handler call and the resulting Markdown with a different engine after reopening.

## Existing interop clients

`make interop` checks the [v0.1 client](interop.md#portable-client-api) against the mdbase-spec reference at the same revision as the standalone suite. Each engine passed all 11 unchanged package tests. The two [full traces](../scripts/interop-compare.mjs) each matched 75 reference observations including policy hooks, deterministic IDs, declaration digests, failure codes and complete envelopes. A separate set of 72 digests matched across action, event and record contracts. This includes build metadata, prereleases, UTF-16 key ordering and numeric formatting. These checks use identical clocks and compare parsed values recursively.

## Finite refinement checks

[Blood verification](models.md) compares sixteen finite graphs with the production runtime, editor, offline exchange, attachment planning, repair and folder notification code. The checks reached 3,745 implementation states and replayed 25,653 transitions. [Attachment tests](transfer-model.md) replayed 8,348 edges with SQLite per engine, then exercised standalone recovery from 156 durable states. Independent client runs exercised all 180 complete editor orders, 442 exchange edges and 1,743 scanner lending edges on each backend. The resident clients also replayed each exchange edge after warming their read caches, including 34 restarts per target. The [SQLite scanner test](models.md#atomic-checkout-and-return) passed all 3,486 transitions across both write and reopen directions.

## Offline peers

The [repair tests](../test/mixed-repair.mjs) recover current, replaced and deleted attachments from devices holding different parts of a collection. They check that a matching private draft on a device behind the log stays private and that repair leaves source bytes, inodes, permissions and modification times intact. Across standalone Blood and Node with both engines, 30 SIGKILL interruptions span the first insert, commit and publication. The opposite host resumes and verifies the resulting backup. Three competing creators win without being overwritten. These tests cover process death, with [separate bounded checks](repair-model.md) for the authorization decision.

[Attachment exchange](sdk.md#exchange-bytes-between-independent-devices) passed 22 SDK file checks across native and Wasm, plus 84 process kills with recovery on the other client across all six directions among native Node, Wasm and [standalone Blood](native-peers.md#share-attachment-bytes). An eight-page Chrome run used separate IndexedDB stores. Download recovery at an unchanged head, offline reads, a return edit with a move, backlinks and both historical byte versions passed. No external requests or page errors occurred. This covers trusted plaintext stores, not remote authentication or power loss.

Use `make replica-demo` for [two live Markdown folders](replica.md#two-markdown-folders), `make replica-interrupt` for process interruption, and `make replica-race` for four competing processes. `make replica-oracle` builds the pinned Rust reference used by `make replica-parity`. See [scope and measurement details](replica.md#evidence).

The [native SQLite peer](native-peers.md) tests run standalone Blood, Node and WASM on the same stores. They check a rename with link maintenance, a late reply, a conflicting title, an atomic refusal, explicit dismissal, a 68-entry continuation and an alternate history. Textual IDs `11` and `2` reproduce a key ordering difference between JavaScript and Blood. The [interruption executable](../bindings/host/test/host_probe.h) delivered 26 SIGKILLs during archive installation, queueing, refusal, append and acknowledgement. Reopening after each cut preserved a complete prefix. Each of two proposed creates appeared exactly once after retry.

## Enforced uniqueness

The [collection rules](https://github.com/mdbase-dev/mdbase-spec/blob/5b01afa9e0c720e9bf5c57b60c5fd803cf423924/07-collection-semantics.md#enforcement) require rejecting new duplicates at every validation level. Both of these checks exercise the portable and resident planners on native and WASM.

- [Paired edits](../scripts/unique-pairs.mjs) independently enumerate 12,288 before and after combinations of two notes. The expected answer comes from comparing sets of conflicting values across the pair. Type membership, folder, repeated elements, order and nulls can change. The expected 1,439 rejections comprise 344 type, 824 collection and 271 path glob cases. The test checks final bytes as well as the decision.
- [Planner comparison](../scripts/unique-plans.mjs) checks 2,268 requests including late failure and recovery. 2,052 match the pinned Connect planner. On updates involving `authors[].name`, `/tags/0` or `/key~1id`, Blood rejects 144 claims that Connect accepts and includes 72 additional duplicate warnings during recovery. The check requires those precise differences. A diagnostic field path cannot reliably reconstruct the selector. Blood uses the original selector on both versions.

The [host tests](../test/unique-write.test.mjs) also include two offline clients competing for one nested value. A single ordered writer accepts one claim, then returns the second edit intact for review after restart.

## Official black-box testbed

`make testbed` runs the independently published mdbase-spec runner. All 16 scenarios passed on each backend, covering two data contract, eleven event/action and three runtime scenarios. See [scope, failure model and evidence checks](testbed.md).

## Production SDK against local Blood peers

`make sdk-tests` runs the [local connector](sdk.md) across both targets against Editor’s pinned SDK 0.9.138. Each engine passed 37 direct client cases, 35 Editor record cases and 8 observation cases. Five exercise pack installation and upgrades, seven cover Bases discovery and execution, and five cover file replacement, ranges and pagination, interrupted uploads, corruption and retry across a restart. Seven more exercise live SDK room text, disconnects, presence, offline checkpoints, stale fields and durable folder holds. Two cross-engine runs closed and reopened ordinary folder devices while a write was unconfirmed. The client and the two Editor modules are unchanged. The testing fixture drives Blood replicas and supplies one simulated hold. No Connect gateway or account participates.

The [10,000-task SDK check](sdk.md#page-a-large-collection) discovered 48 views in three requests and executed one in 40 windows of 250 rows. Both targets scanned the catalog once, received one full path order and used 39 compact continuations. On a shared Linux host, one run through the public SDK took 1.56 seconds for the Wasm view and 0.99 seconds for the native view. Median subsequent pages took 28.6 ms and 17.7 ms respectively. Discovery took 204 ms and 96 ms separately. These are single-run observations with variable machine load. The assertions cover results and work counts, with no timing threshold.

The [offline Editor checks](offline-editor.md#application-checks) run a broader set of upstream UI tests. Both the native library in Node and the Wasm module passed 436 of 442 tests with the same six differences. The runner compares every failure by name and message. Six more tests per target use supported input and real guarded type-pack writes. The stale-title case was separately replayed against Connect's Rust planner. The SDK requested conflict rejection and both planners preserved the newer title.

The [native folder comparison](workspace.md#native-folder-tests) uses TaskNotes 1.0.12 and SDK 0.9.143 with each host in its own process. Eight direct cases passed on each. The unmodified upstream assertions passed 35/39 per host. The remaining four failures on both hosts concern inherited settings, timestamp order, skipped occurrences and invalid statuses. The separate [SDK check](stdio.md#checks) compares complete problems for eleven rejected submissions with the Rust dispatcher, including retries and restart.

The [Reader, Writer and Obsidian comparison](clients.md) ran three paired client checks and nine paired vault checks with SDK 0.9.153. All passed on both hosts. Separate checks cover local attachments on Blood and the pinned Rust host's unenrolled upload refusal. The [interrupted upload test](clients.md#interrupted-attachment-upload) also reproduced two failure modes in the pinned plugin and tested a candidate change in isolation.

The [combined workspace](workspace.md) passed 21 Chrome checks, including a draft that blocked switching, a new task, an attachment, Editor and phone views, a native command extending the backup, byte-identical browser re-export and adding all five TaskNotes packs to an empty Editor collection. Editor passed another 32 checks alone. The TaskNotes 1.0.12 run with SDK 0.9.143 used six direct repository cases and 119 upstream baseline cases. Only the six direct cases use the Blood engine in that suite.

## Local application rehearsal

With six additional declarations, the setup comparison checked 554 requests, including 209 approved full setups and 130 conflicts or refused requests. The other 215 were accepted definition-only assessments. There were no differences under the comparison above. The directory test installed the same six apps into each of two directories in reverse orders, with 12 no-op repeat applications. All 72 existing task files were byte-identical after setup. Two starters were added and the upgraded layout produced three exact backups. A subsequent contract write in each directory changed just one task, using `due` in one and `date_due` in the other.

The optional inputs were TaskNotes `2923993b27fa`, Reader and Reader Extension `6b1800429779`, Board `87de9271084f`, Writer `5de0c6064acc` and the Editor at the reference Connect revision. The Writer and Board manifests were generated with the projects' manifest builders. This checks their declarations and file formats. It does not run the app UIs.

[Setup benchmark](../scripts/bench-setup.mjs) measures only the full reading-room review after opening a session. On the development host, keeping keys paired with their source slots during canonical serialization reduced the five-run median for 10,000 notes from 222 to 13 ms native and 560 to 18 ms WebAssembly. A three-run median for 50,000 notes was 92 and 122 ms respectively. Both sizes returned the same collection and assessment digests as the prior build. Filesystem traversal and session startup are excluded. Use `--size 50000 --runs 3` or `--against PATH` for an interleaved comparison.

## What each comparison establishes

- [App setup](../scripts/setup.mjs) compares installation reviews, adoption decisions, configuration and receipt digests and resulting source files with Connect's setup planner. A local head digest stands in for the replica sequence. Both engines and the oracle receive the same observation metadata. Diagnostic wording can differ. One subset produces 2,640 interleaved UUIDs and ULIDs across 528 starter notes from 32 seeds. These are complete string comparisons.
- [Directory setup](../scripts/setup-directories.mjs) applies a review from one CLI with the other. The default exercise uses the reading room. For additional local declarations, pass one or more app JSON files to both scripts. The directory exercise recognizes the TaskNotes app ID and runs a stock install and a plugin upgrade, then checks the table, contract edit, backups and original bytes. Third-party application files are not needed for the standard suite.
- [Typed merges](../scripts/merges.mjs) compare 3,520 strategy lookups and 6,248 three-way merges with Connect. It checks paths, all document bytes, conflict order and all three sides of 20,763 conflicts. The inputs include shared schemas, custom declaration keys, two types with incompatible rules, time zones, moved records, large numbers, invalid frontmatter, missing fields and mixed line endings.
- [Type inference](../scripts/membership.mjs) checks 780 catalogs and 526 record lookups. Of the catalogs, 533 reject the tested rule. The 568 reported dependencies include indirect file and clock accesses, some through CEL macros with shadowed names. Both engines run the same requests as the Connect membership checker.
- [Catalog loading](../scripts/catalog.mjs) compares 1,355 checks against the Connect registry and new-type planner. It checks the order and identity of active types, contract and implementation digests, conflict and version resolution, and 1,043 diagnostics. The comparison omits message wording and retains paths, fields, severity, type and details.
- [Resource changes](../scripts/resources.mjs) submit 1,694 mutations to the Connect submit planner and both Blood engines. The 521 accepted plans include 113 no-ops. The checks cover changed source bytes, final type names, error codes, reasons and failing operation indices. Separate [integration tests](../test/resources.test.mjs) cover the local file ownership rules, sessions, directory journals and watch updates.
- [Schema checks](schema.md) compare 4,986 direct schema and instance pairs with Connect and a further 365 typed Markdown cases. They compare issue order and JSON Pointers, including root errors, empty keys, recursive references and decimal steps.
- [Deterministic replays](../scripts/replays.mjs) compare native, WASM, the freshly compiled Rust core and 17 pinned expected files. All 2,394 operation results and the enclosing UTF-8 bytes must agree, including object order, number spelling and trace digest. The 88 operations in the standalone `core` log are included in this count.
- [Recovery state exploration](recovery.md#process-exit-checks) replays filesystem states after writer and recovery mutations. Both local hosts recover the 1,940 captured active states. Run `make journal-model` separately or as part of `make conformance`. The [cross-host interruption tests](../test/journal-native.mjs) use real processes as part of `make offline`.
- [Native embedding](embedding.md) exercises the generated C ABI and Python adapter. The conformance run checks the 17 recording files byte for byte through Python while an independent session remains open.
- [Differential cases](../scripts/differential.mjs) generate 15,956 additional primitive operations with a fixed seed. They exercise path equivalence, body merges, edits, document parsing and writing, move detection, typed record merges, regex and CEL. The timezone portion includes 597 names at four instants spanning 1880 to 2400. Rust supplies the expected output for each run.
- [New record writes](../scripts/admission.mjs) compare 981 source checks against Connect. All 101 refusals agree in dimension, limit and requested value. The 860 well-formed examples below the limits also compare value count, maximum depth and the estimated allocation cost. The remaining 20 irregular inputs compare admission separately from syntax diagnostics.
- [YAML and Markdown corpus](../scripts/yaml-corpus.mjs) compares 9,173 parse and write requests against Rust. Four layouts exercise BOMs, newline styles, bare Bases documents, surrounding fields and final delimiters. These cases include aliases, explicit types, inline lists and mappings, quoted strings, multiline block scalars, malformed input and body replacements. The comparison checks field values, error codes and exact document bytes.
- [Backlink queries](../scripts/backlink-differential.mjs) compare 1,536 queries (13,744 returned rows) and 512 individual expression evaluations against Rust. A fresh snapshot and both native and WASM sessions see the same sequence of 256 collection versions. The cases include duplicate IDs, relative paths, embeds, repeated edges, Unicode, a configuration change, creation and deletion.
- [File histories](../scripts/files.mjs) compare 3,453 traces containing 10,119 submitted operations with the typed Connect planner. Of these, 2,460 traces were accepted and 993 rejected. Native and WASM match the reference on the final state and all emitted decisions in the successful traces, including 798 conflicts, 1,108 recovery notes and 1,744 reference rewrites. The 394 [spelling cases](../scripts/link-spelling-cases.mjs) exercise titles, padding, anchors, shadowed names, embeds and links in declared fields. [Archive tests](../test/link-replay.test.mjs) also check the previous planner’s decisions and a refusal at the end of a batch. The runner also resumes 788 WASM checkpoints in native Blood. Rejected traces compare the failing mutation, code and reason. The [host tests](../test/file-history.test.mjs) exercise archive validation, byte limits and unsigned metadata. File bytes remain the host’s responsibility.
- [Resident history sessions](../scripts/check-resident.mjs) repeat 8,986 histories on the two resident targets. They compare the previews and committed receipts with the one-shot planner. Each of 3,137 refusals and another 1,427 forced failures at the end of valid histories leaves the original checkpoint unchanged.
- [Automatic body retention](../scripts/body-cache.mjs) compares 1,152 successive writes with a separate FIFO model and Connect’s supplied prior versions. It exercises 569 evictions, 234 body fills, 148 refusals, 144 forced late rollbacks and 24 cross-target reopens.
- [Retained bodies](../scripts/retained.mjs) check 2,430 histories and 3,510 operations against a Rust `StateView` with an independent body lookup. The comparison covers 620 filled body versions, 420 recorded conflicts and 170 WebAssembly to native restarts, including edits over both LF and CRLF text.
- [Lifecycle planning](../scripts/lifecycle-plans.mjs) compares 669 histories across submission, replay and recovery. The 930 operations include ordered and duplicate actions, generated UUIDs and ULIDs, nested assignments, guard evaluation, overlapping types and membership changes. All 509 successes and 160 refusals match the reference.
- [Mixed catalog histories](../scripts/resource-history.mjs) compare 1,176 traces with 2,673 operations, 601 accepted and 575 rejected. Across 121 restarts the host checks that the saved identity maps preserve a retired resource or record even when rescanning the same path would change its role. This includes invalid configuration repairs, new schema references, staged folder changes and up to 16 interleaved write groups.
- [Typed planner histories](../scripts/plans.mjs) run 1,652 histories with 4,299 operations through the Rust planner, native Blood and WASM. They check all recorded effects and conflicts, dependency sets, warnings by ID and code, 517 link rewrites and 154 broken links. The 609 refusals compare the mutation index, category and reason. Of the 1,043 successes, 299 cross a checkpoint between WASM and native. The adapter supplies the same sorted input maps to both sides before YAML emission. A separate [host test](../test/plan-records.test.mjs) exercises caller order, deterministic ID generation, preview and archive replay.
- [External record histories](../scripts/history-differential.mjs) compare 64 traces with the Rust head planner. Across 3,072 ordered mutations containing 4,262 document operations they compare statuses, effects, aliases, conflict sides, final files and tombstones. Every trace also resumes natively from a WASM checkpoint taken after 17 mutations.
- [Editor saves](../scripts/saves.mjs) submit 1,536 whole-document edits to the Rust API planner and both Blood builds. The adapter supplies an independent base, current document and proposed edit. It compares accepted paths and bytes exactly and checks mapped rejection codes and empty change sets on failures. The seed includes concurrent renames, filename assignments, overlapping lines, repeated YAML keys, CRLF, lifecycle writes and a stale revision.
- [Temporal comparisons](../scripts/temporal.mjs) cover 2,632 independent reads, CEL evaluations, sort/filter requests and writes. They exercise direct formats, date-time unions, local references, arrays, nested properties, mixed formats, multiple matching types and seven timezone settings including the absence of a setting. The [session checks](../test/temporal.test.mjs) also change the collection timezone in place and verify that the order changes without updating the note bytes or revisions.
- [Pack comparison](../scripts/packs.mjs) uses the public Rust pack loader and planner for 603 assessments and 793 applications. Both Blood targets must accept or reject a Rust assessment digest in the same cases, with identical resource actions, resulting revisions, lock bytes and changes. Cases include the runtime pack applied to the Canvas example, TaskNotes migration, seed upgrades, reconfiguration and stale choices.
- [Contract records](../scripts/contract-records.mjs) compare 2,720 selections, projections and write plans to Rust. The checks include 238 reads, 614 create plans and 1,868 update plans. They compare both digests, observed local values, unsets, rejections and machine-readable schema issues. Human-readable diagnostic wording is excluded.
- [TaskNotes upgrades](../scripts/tasknotes.mjs) compare 86 assessments and 86 attempted applications to Rust, including 121 backup writes and 34 refusals. Two disposable directories pass an approval between the CLI hosts in opposite directions. Each commit stages 18 files, preserves all 36 task documents, checks the field aliases on reopen, and performs zero writes on reapplication. A separate mapped `due` edit then updates just one note's `date_due` field and lifecycle timestamp.
- [Collection cases](../scripts/collections.mjs) generate 32 independent collections, with Unicode text, missing fields, unusual line endings and links. Each runs 36 comparisons against the Rust conformance adapters. The harness aligns key order, clock and seed at the inputs. It checks the results, diagnostics, typed error details, document bytes and revisions. It ignores human-readable diagnostic wording and distinguishes additional host metadata. Separate reads and writes check the extra fields returned for validation and batches. See `build/collection-diffs.json` for the first mismatch in each family.
- [Specification runner](../scripts/spec.py) evaluates the assertions in 489 YAML cases, including the 413 marked `pass` and 76 marked `pending` in the pinned Rust runner. `pending` is an upstream tracking label. It is not evidence that Rust would fail the case. The runner implements subset and unordered matching for the specification's expectation language. All eight `verify_after` reads execute on the staged state and after reconstructing a fresh snapshot from the returned changes. Native and WASM results must agree before the expectations are evaluated.
- [Legacy migrations](../scripts/migrations.mjs) upgrade and restore the TaskNotes and Pickle fixtures with five added records. They also exercise 128 generated collections and 128 incompatible variants. The accepted results are reopened by the pinned Connect core, including reads, validation and writes with generated values. `make legacy` also checks the v0.2.1 specification collection at `b61a2f2661000dd7cf5c5ed3f42196f79caa137a`. The 16 chapters and four appendices use three types with inheritance. All 436 operations including those 40 extra checks matched on both targets. The original migration itself has separate assertions. Connect is the reference for operations on its v0.3 output.
- [Move windows](../scripts/moves.mjs) exercise 2,048 additional combinations of duplicate paths, conflicting IDs, Unicode whitespace, repeated bytes and near-matches against Rust. The [10,000-note test](../test/moves.test.mjs) checks the exact ordered pairing of 10,000 empty files without asking the exhaustive reference algorithm to build 100 million edges. [Directory watch tests](../test/watch.test.mjs) also drive a real move split across polls.
- [Evolving histories](../scripts/evolving-planner.mjs) check 1,024 changes over 16 open histories. Each committed or refused change, preview and checkpoint is compared with a full planner rebuild. The Connect oracle checks the decisions, 452 refusals, 24 reported broken links, 24 reference rewrites and a query returning 10,240 rows across those snapshots. Changing a frontmatter ID immediately changes link resolution. Connect reports broken-link warnings for moves and removals, leaving ID-only edits out of that preflight.
- [Resident session traces](../scripts/session-differential.mjs) exercise 1,024 commands over 16 evolving collections. Native and WASM sessions are checked against a fresh Blood snapshot on every command. The operation results at those same input snapshots are checked against Rust. The host also injects 128 external content updates and 80 stale version checks and compares periodic snapshots and bulk diagnostics.
- The spec runner uses small host drivers for multi-step pack, interop and workflow scenarios. These supply fixture assets, clocks, permissions, provider outcomes and process boundaries. No expected answers are passed to Blood. [The migration smoke test](../scripts/migration_smoke.py) reopens the proposed TaskNotes catalog, creates and edits a task, then verifies effective defaults, lifecycle timestamps and contract projections.
- [Changing views](../scripts/bases-session.mjs) compare 768 pages from eight streams of board edits with fresh Blood reads and the full Rust result. Both session backends apply 933 changed notes across 384 collection versions. The independent check covers 3,266 visible rows, their cells, whole-view ranks, group positions and projected properties. The [index tests](../test/bases-index.test.mjs) also check limits, summaries, clock and revision handling, malformed records, changes to IDs and budget overrides.
- [Saved view scans](../scripts/bases-scan.mjs) check 3,978 views against Rust, including 1,630 refusals. Both Blood strategies agree on all rows and errors. Successful reads skip 2,068 files and narrow 2,442 semantic bindings. Windows evaluate display cells in sorted order. In two multiple-error cases this changes which problem appears first relative to the whole-view witness. The test derives the expected order by evaluating semantic keys in Rust, then reevaluates the visible rows in Rust in that order. The same [captured views](../scripts/bases-windows.mjs) and [changing sessions](../scripts/bases-session.mjs) run with and without `--candidates`.
- [Raw Bases plans](../scripts/bases-plans.mjs) compare 1,109 value classes and 4,641 views with the Core planner. This covers 3,263 admitted and 1,378 refused views. The admitted plans include 1,950 complete bounded projections, 2,454 semantic projections, 1,988 unavailable column slots and 86 plans with frozen days. The checks include dynamic keys, field and depth limits, formula cycles, named zones and fixed offsets.
- [Captured inventory comparisons](../scripts/bases-windows.mjs) generate 320 permutations of the five TaskNotes views, using another ordering for storage. Both builds reproduce the Rust evaluator's 1,536 rows, memberships, positions, groups and 18,432 cells. The inputs contain only source records and observations, with no expected order. Slicing the complete Rust results independently yields 1,280 page comparisons, with 1,503 visible rows and 443 grouped row positions. The Rust evaluator provides the full order and cells. The harness derives expected page metadata from these results.
- [Obsidian checks](../scripts/obsidian.mjs) compare against recorded observations from Obsidian 1.12.7, without launching Obsidian. Five TaskNotes views match membership, visible group order and 288 cells, including unavailable values. The test checks 27 additional link property displays. In Kanban Board, two tied rows from different groups have a different *flat* order. All eight rows have empty manual sort keys. `today-done.md` precedes `today.md` in the directory's path order. The controller puts those two in the opposite order on this board and in path order for their tied due dates in All Tasks. Within each group the orders agree. No general Obsidian tie policy was inferred.

The [source tag comparison](../scripts/source-tags.mjs) checks 9,911 documents against Connect’s `capture_source_tags`, including the recorded examples, generated Markdown, Unicode whitespace, mixed line endings and size and work limits. Native and Wasm matched 3,005 exact lists, 6,881 conservative lists and 25 refusals, including tag order and budget failure reasons.

Of 1,035 tag observations, 524 are exact and the other 511 produce conservative supersets. The latter can include extra candidates. Ambiguous tag-dependent decisions can be refused. With the original observations supplied to the directory adapter, all 1,035 tag lists render exactly. [Observation tests](../test/bases-observations.test.mjs) cover rejected names, omitted tags, stale revisions after line-ending changes, deletion and reuse across pages.

The recorded link tables have 36 supplied inputs and one extra observed row without an input. Blood reproduced the membership of 33 supplied rows across 22 groups using `group_order: 'first_seen'`. This comparison ignores the native locale's group order. Multiple links in one string, an empty link and a space-padded target refuse with `link_property`. The directory adapter resolves a same-note fragment against the source record, including `[[#head]]`. The context-free Core property profile refuses it.

The date profile reproduces 127 observations exactly, recognizes 102 invalid inputs and refuses 41 inputs Obsidian accepts. Examples include daylight saving gaps and folds, sub-millisecond fractions and normalized invalid calendar dates.

The full run on 29 December 2026 passed these comparisons on Linux x86-64 with Node 22.22.0 and Blood 0.0.26. This is a finite test corpus. Differential checks can share a bug with the reference and the fixture adapters model only the behavior they exercise.

## Performance method

```sh
node scripts/bench.mjs --rust --runs 5 --sizes 1000,10000 --workloads query,read,validate,links
```

The generated collection has one task type, default priority, a unique title, mixed statuses, dates and tags. The query filters and sorts the tasks, projects two columns, counts all matches and returns a page of 25. `links` adds one outgoing reference per note. The benchmark asserts correctness on every run and reports median, minimum and maximum milliseconds as JSON lines.

Timing starts with a serialized UTF-8 snapshot. It includes processing, parsing source files as required by the operation, and emitting the result. It excludes the directory scan, building the fixture and checking the reply. Native Blood and the Rust adapter run in fresh processes. WASM reuses a compiled instance. The Rust adapter constructs an in-memory collection with fixture record IDs. Its timings include that work. Use this harness to study this particular snapshot workload. Connect's persistent replica, incremental query indexes, distribution builds and actual client latencies have different costs.

For example, a three-run snapshot at commit `2d516a7` returned the same 10,000-note query result in median times of 117 ms (native), 289 ms (WASM) and 274 ms (Rust adapter). The single-record read took 88 ms, 138 ms and 91 ms respectively. Every invocation reloaded the full snapshot. The machine was shared and individual samples varied. Rerun the command on the target host before drawing conclusions.

## Resident query comparison

`node scripts/bench-core.mjs --sizes 1000,10000,50000 --runs 9` keeps a single snapshot per engine for eight requests, each with a warm-up and nine measured variations. Both native processes use the same line-oriented transport. The WASM module is compiled once, outside timing. Each call includes JSON, query compilation, evaluation, ordering and decoding by Node. The benchmark rotates the order and compares all returned values, diagnostics, paths, window counts and group summaries. Each of the eight workloads at 1,000 notes also checks a first call against the original Connect fixture runner.

The [Rust adapter](../scripts/oracle-session.rs) parses documents and captures type membership on open, then uses Core's `QueryPlan::evaluate`, `compare_evaluated` and group reducers. It scans every record and sorts every match. The Blood scan control visits all records and uses the general expression evaluator, keeping a bounded prefix where possible. Normal sessions can also reuse ordered results and [field indexes](query.md#selective-lookups-in-an-open-session) and read selected values directly. The production Connect database, permissions, network and folder I/O are outside this test.

### Changing filters in an open collection

Median milliseconds in a session with 50,000 tasks and pages of at most 25. Compare `4913fba` (before) with `e28841b` (after). The scan columns use the new build with shortcuts disabled. Each workload had one warm-up excluded from the median, then eight measured variations. [Raw times](measurements/query-50000.jsonl) include the first request separately. Test order alternated forward and backward, with the two builds adjacent per engine. One-minute load was 8.6–11.1 on 16 logical CPUs.

| Request | Native before | Native after | Wasm before | Wasm after | Native scan | Wasm scan | Rust scan |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| All tasks, changing offset | 4.661 | 4.500 | 5.522 | 5.096 | 89.681 | 214.749 | 404.103 |
| Exact title, changing key | 0.323 | 0.379 | 0.335 | 0.364 | 88.248 | 192.938 | 500.656 |
| 64-title interval | 14.277 | 0.511 | 29.075 | 0.446 | 80.235 | 173.395 | 435.029 |
| Body substring | 83.389 | 4.767 | 203.402 | 19.588 | 88.626 | 205.179 | 419.594 |
| List of tags, sorted by due date | 92.978 | 13.811 | 223.679 | 31.334 | 97.333 | 217.569 | 410.977 |
| Filtered order, changing offset | 0.489 | 0.334 | 0.389 | 0.309 | 152.495 | 329.421 | 626.116 |
| Computed fields | 143.074 | 88.466 | 349.798 | 212.715 | 127.296 | 295.221 | 1060.763 |
| Group and sum over 64 matches | 111.610 | 1.061 | 251.712 | 0.941 | 128.747 | 259.527 | 585.079 |

The [10,000-task repeat](measurements/query-10000.jsonl) used 12 measured variations at load 8.6–9.6. Ranges, body search, tag filters, computed fields and grouped ranges were faster in all 200 pairs across the two sizes and targets. Exact title lookup already used a posting list. Its median moved by less than 0.06 ms in every comparison, in both directions.

The first use of a column can take longer. For 50,000 notes the first native interval took 24.5 ms versus 18.3 ms before. The grouped query comes later and can reuse that title index even on its first call. The body search still reads every body. Computed fields still evaluate the projections on every candidate. [Query inputs](../src/query_inputs.blood) avoid preparing unused CEL objects and keep the original spelling of dates selected directly. These measurements cover these specific request sequences and generated notes.

Reproduce with the same [runner](../scripts/bench-core.mjs), [artifact digests](measurements/query-artifacts.sha256) and Rust oracle. Place the two native binaries at the named paths with their corresponding `.wasm` files alongside them.

```sh
node scripts/bench-core.mjs --samples --binary build/query-old --candidate build/query-step2 --sizes 10000 --runs 12
node scripts/bench-core.mjs --samples --binary build/query-old --candidate build/query-step2 --sizes 50000 --runs 8
```

## Interactive timings

```sh
node scripts/bench-session.mjs --sizes 10000 --runs 12 --workloads read,query,sync,write
```

A session opens the same 10,000-note fixture once. At commit `f18c81b` opening took 104 ms natively and 210 ms in WASM, excluding WASM compilation. After a warm-up the median read took 0.18 ms natively and 0.10 ms in WASM. The filtered query took 20 ms and 41 ms. The benchmark takes 12 read and query samples and up to 5 samples for mutations. A priority update took 0.27 ms and 0.26 ms. These are wall-clock timings for this machine, including host serialization, command transport and response decoding. They exclude reading and writing files. A content-only edit preserves path and ID. A rename or schema update has a higher cost. This benchmark has no resident Rust comparator.

The [page tests](../test/query-window.test.mjs) compare 90 windows per engine with an unsliced sort. The cases include missing values, multiple types, ties, expression errors, computed columns, grouping, a zero limit and a maximum signed integer limit.

## Query index measurements

```sh
node scripts/bench-index.mjs --size 10000 --runs 12
```

The benchmark requests a page of 25 from an open session. It uses an equivalent but distinct predicate spelling to measure building each order, then requests the same page again. Finally it changes a note so it becomes the first match, and reruns the query. Each answer is checked against an independent stateless query. The timer includes request and response processing, and excludes opening, importing the edit and verifying the result.

On the shared machine, native medians were 18.2 ms to build, 0.68 ms to reuse and 0.50 ms to refresh. WASM took 27.5 ms, 0.60 ms and 0.55 ms respectively. The earlier interactive measurement predates the index. Machine load varies. Compare like workloads within a run.

[Candidate tests](../scripts/query-candidates.mjs) compare 3,092 complete plans including requirements, with 9,541 Rust matches. [Lookup tests](../scripts/query-lookups.mjs) exercise 3,456 queries, 260 inventory changes, 32 moves and 8 rejected replacements. They include typed range comparisons, tag membership, substrings and grouped ranges. Both resident targets visited 94,562 of 201,565 possible records and returned 9,354 diagnostics. Both session targets must reproduce every row, warning and order from a fresh evaluation. Rust fixtures enumerate records by derived UUID. The cross-engine check compares diagnostics by path while retaining their order within a record. It omits human-readable diagnostic wording. An absent context record returns `context_not_found` even for an otherwise empty result.

[Predicate regressions](../test/query-predicates.test.mjs) compare whole replies on both targets against same-session scans, fresh evaluations and expected counts. They cover Unicode ordering, missing values, read defaults, replacement of type definitions, moved records, repeated edits and the grouped row limit.

[Query index tests](../test/query-index.test.mjs) check 222 additional predicates over mixed data against full CEL, repeated edits crossing a page boundary, a newly failing predicate, and index eviction. A query with a computed selection or filter diagnostics still needs to report those diagnostics outside the page.

## SQLite query provider

The [indexed query run](../scripts/sql-queries.mjs) checked 2,688 calls across 48 collection snapshots with 14,947 projected rows, 36,801 total matches and 3,867 diagnostics. The SQLite path handled 1,763 and hydrated 8,100 records. The remaining 925 used the complete evaluator. See [indexed sessions](indexed.md) for eligibility, transaction behavior, and the failure-injection tests.

```sh
node scripts/bench-indexed.mjs --size 50000 --rounds 36
```

The measurement below uses the same 50,000 generated task notes in an ordinary resident session and in one with all nine selected columns and folded bodies. Each round edits one note, looks up one title, reads seven rows from a changing 20-title range, then finds the most recently modified notes. Every fourth round includes a different case-folded substring. The script alternates the timing order and checks every result against its counterpart outside the timer. Both engines completed all 117 reads on SQLite without a fallback.

| Step in milliseconds | Native session | Native with SQLite | Wasm session | Wasm with SQLite |
|---|---:|---:|---:|---:|
| Open once | 396 | 2,518 | 553 | 2,825 |
| Edit and refresh | 0.218 | 0.854 | 0.126 | 0.608 |
| Exact title | 0.199 | 0.435 | 0.128 | 0.326 |
| Title range | 16.395 | 0.822 | 24.808 | 0.613 |
| Five most recent with a timestamp | 81.714 | 0.888 | 195.601 | 0.634 |
| Body substring | 192.832 | 11.407 | 489.254 | 11.124 |

These are medians after opening, except for the single open measurement. Only the edited records are timestamped in this workload. SQLite uses an index range search to exclude absent timestamps. The ordinary session has its own fast equality lookups. A substring still scans pre-folded bodies. The SQLite database occupied 22,343,680 bytes on each backend, additional to the memory for the resident session and host. This measures one shared Linux x86-64 run with local Node 22, excluding WebAssembly compilation and disk reads.

## Ordered history timings

`node scripts/bench-history.mjs --size 50000 --rounds 15` measures in-memory typed writes through the public asynchronous API. Every note has a link, a unique title, a status and a priority. A mutation changes the title and toggles the status. Each round checks a preview, its matching commit, the lifecycle timestamp, a rejected attempt to duplicate the new title, and a refreshed sorted page of up to 25 results. Times include the JS round trip. Opening and running the first query are one-time measurements, the rest are medians, in milliseconds.

| Target | Open | First query | Preview | Commit | Read | Duplicate rejection | Next page |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 239 | 386 | 0.41 | 0.26 | 0.22 | 0.29 | 0.37 |
| WASM | 210 | 516 | 0.47 | 0.32 | 0.22 | 0.31 | 0.35 |

These are single-operation updates that preserve the path, configured link ID and type membership. They reuse the query’s record and uniqueness indexes. The measurements exclude WASM compilation, disk commits, checkpoint serialization and reference rewrites. A move, resource change or multi-operation submission may require a full scan or an index rebuild.

## Local durable writes

The [SQLite store](store.md) has an independent [interruption suite](../test/store-interrupt.mjs). It kills a process during creation, typed publication, conflict acknowledgement or checkpoint installation, then opens the file with the other Blood backend. All 40 interruption checks recovered the expected version, retried a keyed batch and verified the result by replay. A separate test uses an SQLite trigger that aborts the conflict index update after the corresponding receipts have been staged.

For a local memory-backed filesystem run, `node scripts/bench-store.mjs --size 50000 --rounds 32` started from an 11,010,048-byte database on each target. Adding the 32 edits grew each file by 32,768 bytes before saving a new checkpoint. Median commit time was 1.20 ms natively and 0.99 ms with WASM. An identical retry took 0.22 and 0.17 ms respectively. Both tests saved a checkpoint, added one more change, reopened with the other backend and checked all 33 changes. The benchmark ran under load. These figures exclude physical storage latency. A disk with durable synchronization has different costs.

## Backlink timings

```sh
node scripts/bench-backlinks.mjs --sizes 96,1000,10000 --runs 5
```

Each document links to itself and its successor. The query keeps rows with exactly two incoming sources, selects their backlinks and returns a two-row window. Retargeting one edge removes two rows from the match count. Five sessions per backend give the medians in milliseconds, including command transport and decoding. Opening each session, compiling WASM and applying the edit are outside the timed calls.

| Notes | Backend | First query | Repeat | Query after one edit |
| ---: | --- | ---: | ---: | ---: |
| 96 | Native | 1.13 | 0.70 | 0.66 |
| 96 | WASM | 3.49 | 2.33 | 1.40 |
| 1,000 | Native | 7.09 | 4.84 | 4.95 |
| 1,000 | WASM | 14.73 | 9.57 | 9.84 |
| 10,000 | Native | 66.23 | 36.77 | 38.54 |
| 10,000 | WASM | 134.18 | 82.07 | 81.12 |

Before the reverse index, the same 96-note first query at `5706d3e` took 251 ms native and 405 ms in WASM. The measurements are indicative. Load varied on this shared Linux x86-64 host. Dense graphs, especially many notes with the same target name, have different costs.

## Saved view timings and WASM memory

```sh
node scripts/bench-bases.mjs --size 10000 --runs 5
node scripts/bench-bases.mjs --size 50000 --runs 1
```

A saved Kanban view filters on status and tag, sorts on due date and title, groups by priority, evaluates a formula and displays 25 rows. The benchmark checks order, cells, effective properties and positions within each group against expectations computed separately in JavaScript. It measures session opens after WASM compilation, a first page, another page, then the first page after importing one edit. Import and verification time are excluded. The test uses in-memory notes plus resources. A directory's 50,000-file limit counts resources too.

These earlier release samples before the incremental sorter on a shared Linux x86-64 host with Node 22.22.0 show wall time in milliseconds. The 10,000-note rows are five-run medians. Larger rows are single observations. Linear memory is the size of the WASM addressable buffer at the end, including unused capacity. It excludes JS heap and runtime overhead.

| Notes | Backend | Open | First page | Other page | After edit | Linear MiB |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 10,000 | Native | 189.35 | 156.03 | 1.91 | 37.27 | — |
| 10,000 | WASM | 223.42 | 221.38 | 1.94 | 53.53 | 62.63 |
| 32,000 | Native | 710.01 | 611.95 | 2.25 | 463.54 | — |
| 32,000 | WASM | 1007.01 | 858.99 | 2.35 | 682.54 | 191.56 |
| 50,000 | Native | 890.26 | 794.87 | 2.08 | 762.42 | — |
| 50,000 | WASM | 1287.12 | 1357.51 | 2.26 | 1775.12 | 297.00 |

Before compacting indexed records and reserving pages, one 50,000-note run took 58.1 s to open and 15.4 s for the first page in V8. In a separate 32,000-note profile the garbage collector took 13,142 of 15,034 sampled ticks. With compact records alone the 32,000-note WASM session reached 166.44 MiB of linear memory and took 13.7 s to open. The [reservation](architecture.md#webassembly) trades a little extra space for fewer growth events. The 100-note sample used 2.25 MiB. Use a worker for expensive operations and measure on the actual target device.

After adding incremental ordering, a fresh three-run comparison on the same host kept both builds and used the same inputs. For 50,000 notes the median page time after the edit went from 660.40 to 19.28 ms natively and from 886.12 to 24.66 ms in WASM. For 10,000 notes the medians went from 37.01 to 8.21 ms and from 49.61 to 8.29 ms. The WASM addressable buffer remained 297 MiB at 50,000. This compares the saved order after one edit. Load, first-page time and the cost of scanning a directory are separate.

`node scripts/bench-board.mjs --size 50000 --rounds 6` also times a changing board including synchronization. It reconstructs an independent expected order from JS objects after each change and checks paths, revisions, cells, projected properties, group positions and ordinals. It covers edits to display fields, sort keys, grouping keys, membership and batches of 16 changes. After the follow-up to reuse groups and unchanged keys, 37 pages per host at 50,000 notes checked 925 displayed cards in each build. The median time including sync was 2.39 ms for a title change, 18.69 ms for a sort change and 16.56 ms for a group change in native. In WASM it was 2.61, 19.34 and 19.94 ms respectively. These are six-sample medians for a 25-row page on one machine.

The `--files` variant of `scripts/bases-session.mjs` checks 2,130 changes, 384 snapshots, 768 pages and 3,134 visible rows and group placements against fresh reads and Connect. Some reads follow several observations. `node scripts/bench-board.mjs --size 50000 --rounds 6 --files` checked 1,375 cards on 55 pages per engine. Including import and the next page, median addition, rename and deletion times were 20.37, 21.67 and 18.95 ms natively and 24.63, 29.46 and 25.77 ms in WASM. The initial load and first page are separately measured, 970 and 818 ms in native, 1,250 and 1,144 ms in WASM for this run.

## Raw saved view scan

`node scripts/bench-scan.mjs --size 50000 --runs 5` times a fresh order over the same resident 50,000 tasks and one view document. It alternates equivalent declarations and strategy order, discards one warm-up pair, verifies that no prior order was used, and checks every returned row and property in a 25-row middle page. Times include the call from JavaScript, raw source checks, semantic evaluation, sort and page display. A shared Linux x86-64 run produced these medians in milliseconds.

| Filter | Rows matched | Raw exclusions | Native full | Native planned | WASM full | WASM planned |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Open, area 4, due before Jan 17 | 1,948 | 48,053 | 308.61 | 190.43 | 570.26 | 249.98 |
| Open | 37,500 | 12,501 | 387.23 | 340.86 | 544.89 | 499.64 |
| Priority at least three | 30,000 | 0 | 357.48 | 342.85 | 579.14 | 496.12 |

The third predicate cannot exclude any raw values. It still benefits from reading fewer fields in the tested inventory. The measurements include background load. Short differences are particularly sensitive to noise. This strategy still visits every note when constructing a new order.

## Evolving inventories

`node scripts/inventory.mjs` replays 318 batches through native and WASM sessions, a session forced to reconstruct each new catalog and a fresh evaluator. They agreed on 2,365 notifications including 285 moves, 2,880 planned operation comparisons and the final bytes and record inventory order at every checkpoint. The cases include duplicate IDs, malformed records, shared stems, ambiguous spellings and edits queued across multiple imports.

`node scripts/bench-inventory.mjs --size 10000 --rounds 6` times the observed delta and checks query results and final contents separately. The earlier three-round run rebuilding a 10,000-note catalog on every record change took 197 ms for an addition, 191 ms for a rename and 194 ms for a deletion in native. WASM took 271, 258 and 258 ms. After incremental indexing the corresponding medians were 0.46, 2.12 and 0.87 ms natively and 0.22, 2.62 and 0.91 ms in WASM. At 50,000 records over four rounds the times were 0.99, 11.22 and 3.40 ms natively and 0.54, 11.78 and 5.09 ms in WASM. No disk traversal, link graph construction or query time is included. The shared host was busy.

## Type inference on open

`node scripts/bench-membership.mjs --size 10000 --runs 6` opens the same in-memory notes with four different type definitions and checks the total and the first five paths after each open. The timing excludes the query, disk I/O and WASM compilation. To compare builds, pass `--against path/to/previous/mdbase` with a sibling `mdbase.wasm`. The script alternates the order of the two builds on successive runs.

These are six-run medians in milliseconds on the shared Linux machine before and after compiling type predicates once per catalog.

| Declaration or predicate | Native before | Native after | WASM before | WASM after |
| --- | ---: | ---: | ---: | ---: |
| Explicit declaration | 159.78 | 162.44 | 163.14 | 154.49 |
| Path glob | 110.92 | 110.81 | 129.77 | 130.37 |
| CEL | 175.97 | 148.58 | 286.16 | 183.08 |
| Glob, field presence, regex, comparison and CEL | 245.74 | 167.55 | 366.68 | 171.23 |

Simple cases varied with load. Compiling the combined rule once reduced median open time by 32% natively and 53% in WASM. An accepted type change builds a new set of predicates. The catalog tests also check that rejected changes preserve the working rules.

## Real folder API

The [production SDK comparison](folder-performance.md#notification-checks-in-an-sdk-client) includes 828 publications and 136 process opens across memory-backed and SSD runs. A separate run measured durable write waits through Linux file synchronization calls.

The [updated Node open path](folder-performance.md#opening-a-node-folder) was compared against the previous native and Wasm hosts over 32 visits, then repeated on Wasm over 24 more. The format tests check ordinary and malformed openings in both transports. The comparison used full folder checks for every save.

The [six-host comparison](folder-performance.md#how-soon-can-i-use-the-folder) measures save, first open, reopen and time to first results on the same 10,000 notes, including 4,200 tasks. It includes the standalone host, its optional concurrent file checks, both Node folder backends, and Connect storage with either planner. The report includes traces and reproduction commands. The [Blood 0.0.28 upgrade](compiler-upgrade.md) holds those optimizations constant and compares artifact size, build settings, queries and compatibility. The earlier measurements below give historical context.

`node scripts/bench-local.mjs --vault --reference --runs 5` makes three separate copies of the test vault after an in-memory migration. Each copy has 10,000 content notes including 4,200 tasks, 17 type files and the collection configuration. The same public folder methods run on each copy, including journal, lock and local database costs. The comparison checks revision hashes, returned paths and titles, edited bytes, an external change, preserved IDs after reopening and the last query page. The write clock is checked against the time interval separately before comparing the documents.

Times below are milliseconds on a shared Linux x86-64 machine. The temporary folders were on tmpfs. Open and reopen are single calls, with no persistent state and with existing state respectively. Other cells give medians of five calls after opening and warming the query indexes. The measurements include JavaScript, the worker and host storage. The different engines persist different amounts of state. Use a local disk and repeat with an application workload before predicting latency.

| Operation | Native Blood | WASM Blood | Connect Rust |
| --- | ---: | ---: | ---: |
| Open new copy | 559.31 | 906.03 | 5873.85 |
| Read one record by ID | 0.39 | 0.40 | 0.18 |
| Query one task by ID field | 0.22 | 0.42 | 1.56 |
| First 25 open tasks by title, then path | 0.68 | 1.18 | 8.84 |
| Rescan unchanged folder | 31.53 | 45.92 | 43.82 |
| Save a task title | 82.42 | 123.79 | 4.92 |
| Rescan after one external change | 38.17 | 72.58 | 46.36 |
| Reopen | 811.08 | 937.11 | 211.89 |

The Rust client had the fastest saves and reopen. A warm metadata scan can use a single native walk to collect all file stamps, including for the WASM host. Scans fall back to individual file checks when the directory layout changes.

Blood's default save checks the folder for outside edits. A separate run with `--vault --targets --runs 3` measured 9.30 ms for native saves and 4.33 ms for WASM saves. This opt-in mode narrows the check for eligible edits. It can miss changes in unrelated files until the next scan. See [folder write checks](local.md).

### Direct Blood host

`make library-tests` builds an independent Blood client and a separate interruption probe. The client creates linked notes, guards a revision, renames the target and reopens by ID and by its old path. The probe exercises 77 process deaths across three writer and recovery combinations. These cover interrupted renames with backlink updates and deletions, competing edits, held versions and interrupted SQL commits. This exercises process death on a live filesystem. Physical disk failure and power loss remain untested.

With [Blood planning inside Connect’s Node addon](connect-planner.md#connects-node-package-with-blood-planning), `make hybrid-parity` matched 2,303 / 2,303 operations. Connect’s own folder host and SQLite history remain in use. The same control with Rust planning matched all 118 operations in three targeted groups.

With six app fixtures, `make library-parity` matched Rust on 2,301 of 2,303 folder operations, including all 179 application operations. Two checks intentionally preserve the previously accepted view after the same rejected schema reappears. The upstream JS suite passed all 35 tests. See [host usage](library.md).

A later run with `--backend standalone --vault --runs 5` exercised the complete Blood host and its SQLite binding. A fresh 10,018-file copy opened in 803 ms and reopened in 736 ms. Median lookup took 0.42 ms, the filtered page 1.84 ms, an unchanged scan 36.9 ms and a one-file refresh 34.3 ms. A normal save, including a byte check of the whole folder, took 124 ms. A separate `--targets` run measured 3.5 ms per save, with the weaker comparison described above. The fixture and temporary storage match the larger comparison, but these samples ran under different load.

On 10,000 synthetic task notes, a one-record refresh went from 621 ms to 39 ms in the same benchmark. The initial host read all files and built a new collection. It now checks names and file metadata and sends at most 1,000 edits to the live planner. A changed catalog, layout, held version, unsupported input or larger set still takes the full path. Tests cover the cutoff, cross-client reopening and a rejected SQLite commit after planner admission. The default write path rereads source bytes. Six tests pause it just after journal publication to change an input or the layout before installation.

The [Rust folder client](library.md#embed-the-folder-host-in-rust) passed its five integration tests, one raw folder test, the Rust quickstart and all six adapted public collection tests. The [build script](../scripts/test-library-rust) documents all changes to the tests. It compiles the original `mdbase-node` source against the new client. `make library-addon-parity` passed all 35 upstream tests with the Blood WASM file and this addon. With the six app fixtures, 2,301 of 2,303 operations matched the Rust addon and on-disk files, with the same two reintroduced-schema differences. The comparison includes 578 expected rejections. The 28 new time-zone calls check creation, writes, direct and bulk reads, diagnostics, repeated configuration changes and reopening on both sides of a daylight saving transition.

### Shared offline folders

`make native-checkout-tests` includes the original 12 functional tests and 17 recovery tests. Four combinations of the standalone host, Node's native engine and Node's WASM engine interrupt the writer 23 times each. There is a separate interruption followed by an ambiguous disk edit. Inspection leaves inode identities, sizes and timestamps unchanged. Tests also replace a journal manifest without changing its ID, truncate and replace a private database, attempt to apply a page with an attachment or path obstruction, and recover a draft after accepting a competing create. The shell commands in [two folders](native-checkouts.md) reached four entries with identical files in the two checkouts.

The additional suites cover [competing changes to attachments](../test/mixed-folder-races.mjs), [file and directory exchanges](../test/mixed-layout-interrupt.mjs), [resolution retries](../test/mixed-resolve-retry.mjs), [submit retries](../test/mixed-submit-retry.mjs) and [restoring shared bytes from multiple independent devices](../test/mixed-repair.mjs). They use actual SQLite files. The 51 repair tests interrupt copying and publication on both sides, including races where a competitor has already created the destination. Each host also dies before committing three 1.5 MiB versions, once SQLite has spilled dirty pages to the main database. The other host rolls back the incomplete transaction on writable open, restores the missing versions, checks database integrity and joins a fresh reader. Separate cases use a store containing only a replaced or a newer version, a history of deleted files and a private database belonging to another checkout.

The [revision size tests](../test/replica-sizes.test.mjs) use a [two-entry archive](../test/fixtures/sizes-3e5f5d2-log.json) made by commit `3e5f5d2`. Its two distinct file IDs describe one revision as both five and six bytes. Both engines can still read the archive. The [standalone SQLite tests](../test/native-peer.mjs) verify that a bad second entry leaves no reservation for the first and that importing the entire archive cannot bypass the check on individual pages.

In a separate `make native-peer-race` run, two standalone processes, the native Node client and the WASM client made 25 log commits. Exactly one claimed the contested filename. All 24 unrelated writes survived. The clients also queued 25 offline submissions and reopened twelve times. `make library-addon-race` contested the folder lease across the four Blood clients and the Rust reference for twelve rounds including four process deaths. It accepted twelve saves and refused 84 stale ones.

## Offline browser

[The browser suite](../scripts/test-browser.mjs) ran 49 named checks on the generated HTML over a local file URL in desktop Chrome, including 390 and 320 pixel layouts. It covered folder import, JSON export, input escaping, typed filters, renames, merges, saved Bases views, 10,000 generated records, saved collections across reloads, stale drafts and deletion followed by name reuse. A second tab injected a synchronous exception after requesting both IndexedDB puts. The pending file and metadata changes were absent on reload. The run recorded no page errors or HTTP requests. The separate [storage adapter tests](../test/browser-library.test.mjs) exercise queued operations, time-only changes, rollback, reordering, collection identity and restoration with real WASM. See [browser setup](../examples/browser/README.md).

The [two-peer suite](../scripts/test-exchange.mjs) ran 53 checks in Chrome at widths from 320 to 1,440 pixels. It exercised a lost reply, independent offline queues, stale writers, conflict review and per-field resolution. The native CLI opened a browser download, confirmed its queued edit and synchronized a third device. The page rejected an altered log, accepted the valid extension and merged a pending rename. An ordinary editor change in a checked-out Linux folder returned as the fourth entry. Both browser copies retained it across reload. Native Blood reopened the final browser download and compared the note and backlink byte for byte against disk. The run saw no HTTP requests or page errors.
