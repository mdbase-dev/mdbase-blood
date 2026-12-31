# mdbase-blood

A working port of the [mdbase](https://mdbase.dev) Markdown database engine to [Blood](https://github.com/anomalyco/blood). One implementation builds a native executable and a freestanding WebAssembly module. It can open a directory of Markdown, validate typed records, run CEL queries and saved views, and preview or commit edits to the original files.

This is an **experimental implementation**. Use a disposable copy of a collection for write testing. Blood is pre-alpha. Keep your source files and backups independent of the binary.

## Try it

With a [local archive](docs/releases.md), use the included `build/mdbase` or open `build/playground.html` in Chrome. `make bundle` produces the small source and binary archive. `make offline-kit` includes the pinned Blood distribution and checks a rebuild from an empty compiler cache.

Build a standalone command with Make, Clang and a system linker. The native executable reads local collections without Node.js, a Rust runtime or an installed Blood compiler. `make setup` downloads and checks the pinned Blood 0.0.28 archive under `.tools/`. The installer knows Linux x86-64 and arm64 and macOS arm64. Development and testing here used Linux x86-64.

```sh
make setup
make native
build/mdbase -C examples/tasks query \
  --where 'status == "open"' --select title,priority --sort priority
```

The [native CLI](docs/native.md) can validate files, evaluate CEL, execute views and keep an interactive collection open. Edits are previews by default. On a disposable copy you can add `--apply` to commit a valid plan through the [local journal](docs/recovery.md).

For scripts that use the current mdbase CLI, run `make data-cli` and try [the local data commands](docs/data-cli.md) in a disposable folder. `build/mdbase-data` supports init, read, query, types, validate, create, update, rename, delete and batch. Its writes **apply by default**. Pass `--dry-run` for a preview.

The [SDK folder server](docs/stdio.md) lets the stock Connect thin client read and edit a real directory through `build/mdbase-data serve --stdio`. It starts read-only. Opt in with `--apply` to publish guarded batches and keep retry receipts across restarts. The [file API](docs/stdio.md#attachments-in-a-real-folder) can stream attachments, upload and replace bytes, or move an image and repair its links in the same transaction.

[Reader, Writer and Obsidian tests](docs/clients.md) run production SDK clients against a folder and pass edits between two vaults. They also reproduce an interrupted attachment retry and test a client-side fix in isolation.

[Blood planning with Connect storage](docs/folder-performance.md#one-sdk-client-across-four-processes) is also available for comparison. `make sdk-hybrid` runs receipt and app tests through the embedded planner. `make sdk-storage-bench BENCH_ARGS='100 4 3'` compares real SDK edits and reopens on a small generated folder.

With sibling TaskNotes and Connect checkouts, `make tasknotes-folder` exercises the production TaskNotes repository on disk. [Eight direct tests passed](docs/workspace.md#native-folder-tests). On the original storage suites Blood and Connect each passed 35 of 39, with the same four differences from the in-memory fixture.

With Node.js 22.18 or newer, build the WebAssembly target, launch the same demo through Node and generate the offline browser app.

```sh
make all
npm run demo
make local-demo
make replica-demo
make playground
```

On Linux, `make local-demo` runs a complete [folder example](examples/local.mjs). It writes two notes together, follows a rename, handles an outside edit, and recovers both versions on the other backend. The demo cleans up its private copy.

Run `make replica-demo` for a [two-folder sync example](examples/replica.mjs). Change a task in one copy and rename it in the other, interrupt delivery after the log commit, then resume both on opposite backends. [Offline peers](docs/replica.md) explains the local exchange and the limits of the experiment.

[Transfer attachment bytes](docs/native-peers.md#share-attachment-bytes) with `mdbase-local peer` or the [SDK](docs/sdk.md#exchange-bytes-between-independent-devices). Each device can keep its own offline copy. The standalone client and Node can reopen each other's queues and SQLite file stores.

The [backup commands](docs/backup.md) verify an offline Editor backup, export the current Markdown folder as a ZIP, edit records without discarding earlier attachment versions and produce a new backup. The native executable performs these operations directly in Blood. Use [`peer restore` and `peer backup`](docs/backup.md#restore-a-full-backup-into-a-native-log) to review a full Editor backup, install it in native SQLite stores, and bring later edits back to the Editor.

Run `make native-library` for [offline editing with a persistent log](docs/native-peers.md). `build/mdbase-local peer --help` covers queuing, querying, retrying, and exchanging edits with the same SQLite stores as the Node clients.

Use [two ordinary Markdown checkouts](docs/native-checkouts.md) with `build/mdbase-local checkout`. A device can queue outside edits, join a log, review rejected work and recover a save started by another host. [Opt in to attachments](docs/native-checkouts.md#bring-photos-and-other-files) to exchange photos alongside their notes, review competing file versions and take a complete backup.

Run `make workspace` with local TaskNotes and Connect checkouts to build [TaskNotes and Editor in one offline file](docs/workspace.md). Open `build/workspace.html`, add a task in **Fieldwork**, and select **TaskNotes → Open in Editor**. Edit the Markdown, then return through the collection menu. Both apps use the same Blood database.

Run `make editor` with a Connect checkout to build the [offline mdbase Editor](docs/offline-editor.md). Open `build/editor.html` in Chrome, import a copy of an existing folder or start with Field notes, and download a Markdown ZIP or a complete backup. Its Wasm engine and local IndexedDB store work without a server.

Run `make sdk-demo` with a Connect checkout to use the [production mdbase SDK](docs/sdk.md) on local Blood peers. Queue a change offline, reopen it with the other engine and merge changes across two ordinary folders.

Open `build/exchange.html` for a [two-device experiment](examples/browser/exchange/README.md). Edit the same task offline, drop a reply after the log commits, reload and recover, or resolve conflicting titles and Markdown. Both copies and their log can move between the browser and native Blood as JSON files. Use [`build/mdbase exchange`](docs/exchange.md) to join from the terminal without Node.js. The [`peer` commands](docs/exchange.md#edit-the-same-notes-in-ordinary-folders) can also check out the downloaded log into a Markdown folder and return your edits to the browser.

Open `build/playground.html` directly in Chrome to [try the engine offline](examples/browser/README.md). Switch between editable field notes, a TaskNotes Bases collection and 10,000 generated notes. Use **Open → Browser copies** to save edits across reloads or export the changed files as JSON. Imports always leave the original folder untouched.

There are no npm dependencies. The command-line demo opens the three notes in [examples/tasks](examples/tasks). It returns **Print maps** with priority 1 and **Check permits** with priority 3. The type supplies the second priority at read time. It isn't written into the note.

```sh
bin/mdbase-blood.mjs -C examples/tasks validate
bin/mdbase-blood.mjs -C examples/tasks read 'Tasks/Check permits.md'
bin/mdbase-blood.mjs -C examples/tasks query \
  --where 'status == "open"' --select title,priority --sort priority

# Preview a rename that also rewrites a link in Check permits.md.
bin/mdbase-blood.mjs -C examples/tasks rename \
  'Tasks/Print maps.md' 'Tasks/Print survey maps.md' --update-refs

# Inspect a saved view and list the files it needs to evaluate.
bin/mdbase-blood.mjs -C examples/bases explain-base Views/Projects.base --candidate-paths

# Execute a saved Obsidian Bases view with an explicit date property.
bin/mdbase-blood.mjs -C examples/bases base Views/Estimates.base \
  --property-types '{"due":"date"}'
```

The Node CLI runs WASM by default. Add `--native` to use the native executable. Writes are previews unless you specify `--apply`. A second invocation makes a fresh plan. To condition an edit on what you read, pass the returned `revision` to `--if-revision`. Run `bin/mdbase-blood.mjs --help` for other commands.

For a [three-way editor save](docs/editor.md), keep the version you opened. `bin/mdbase-blood.mjs -C notes save entry.md edited.md --base original.md` previews a merge with the current file. Conflicts leave the collection unchanged. Use `build/mdbase -C notes merge entry.md edited.md --base original.md` to [review both versions and choose individual fields](docs/editor.md#review-and-resolve-a-conflict).

If an interruption leaves a journal, inspect it with `build/mdbase -C DIRECTORY recover` or `bin/mdbase-blood.mjs -C DIRECTORY recover`. The two hosts share the same journal format. [Recovery](docs/recovery.md) explains how the lock, backups, preview and commit marker work.

## Embed it

Use [the Rust collection API](docs/library.md#embed-the-folder-host-in-rust), [Python or C](docs/library.md#c-and-python-in-the-same-process) to open a durable folder in process on Linux. `make library-shared` builds the SQLite-enabled library. With a Connect source checkout, `make library-addon` links its original Node addon to this library. [Run the existing clients](docs/library.md#run-an-existing-application) to compare their edits and file contents.

Use [LocalFolder](docs/library.md) to host a folder directly in a Blood application. It keeps IDs across restarts and renames, publishes changes, repairs backlinks and preserves both versions after conflicting saves. Run `make library-client` to test a separate Blood package or `make native-library` to build `build/mdbase-local`. This optional Linux host uses system SQLite.

To embed the database in [another Blood application](docs/blood.md), run `make blood-client`. The example links the engine as a normal package, opens a collection and queries it without a server. `make blood-package` stages a source-only copy in `build/blood/mdbase`.

```sh
build/blood/notes-cli examples/tasks '{"op":"query","where":"status == \"open\"","select":["title"]}'
```

Run `make package` with npm and TypeScript 6 available. This builds a private, machine-local `build/mdbase-blood-0.1.0.tgz`, installs it in a disposable project offline, compiles a [strict TypeScript client](test/consumer.mts) and runs it against each backend. Use `npm install /absolute/path/to/mdbase-blood-0.1.0.tgz` in a local application. The archive includes the native binary for the build machine and a portable WASM binary.

For a Linux SDK application, use `make package HOST_LIBRARY=1` to include both folder processes. `make sdk-installed` also launches the [SDK connector](docs/stdio.md) from the installed archive and checks a guarded edit after reopening. This uses the SDK fixture from the pinned Connect checkout.

- Import `mdbase-blood` in browsers and workers. The `mdbase-blood/mdbase.wasm` export locates the asset for your bundler.
- Import `mdbase-blood/browser` for [persistent browser collections](docs/browser.md) backed by WASM and IndexedDB, including guards against stale edits from another tab.
- Import `mdbase-blood/node` for the local filesystem, bundled WASM loader and native process adapters.
- Import `mdbase-blood/replica` to [edit offline on multiple devices](docs/replica.md). Peers replay edits, merge concurrent changes and keep a record of competing versions. This experimental exchange uses a trusted local log.
- Use `ReplicaFolder` from `mdbase-blood/replica-folder` to [review rejected offline edits](docs/native-checkouts.md#resolve-an-offline-edit). Keep either copy, save both, enter a merged document or confirm a deletion. [SDK clients](docs/sdk.md#review-an-offline-draft) can resolve a single note directly.
- Use `openReplica` and `openReplicaLog` from `mdbase-blood/node` or `wasmReplicas(bytes)` from `mdbase-blood/replica-session` for [resident peers](docs/replica.md#resident-peers). These can exchange the same packets and archives while keeping the active collections in memory.
- Import `mdbase-blood/local` for the [asynchronous folder API](docs/local.md) with persistent IDs, guarded batches, links, change notifications, holds and recovery. Choose `backend:"standalone"` for the full Blood host. [Existing package clients](docs/local.md#try-the-existing-javascript-package) can also load the adapter.
- Import `mdbase-blood/indexed` for [indexed queries](docs/indexed.md) and `mdbase-blood/store` for [durable ordered history](docs/store.md).
- Import `mdbase-blood/interop` for [events and actions](docs/interop.md). `createInteropProfile(engine)` provides a v0.1 `InteropClient` for existing applications. Run `make fieldwork` to complete a task, publish an event and create a linked review task.
- Import `mdbase-blood/cel` to [evaluate CEL on one standalone Markdown record or workflow activation](docs/cel.md).
- Import `mdbase-blood/workflow` to [plan or execute workflows](docs/workflows.md) using that client. `make workflow-demo` writes a linked review task on disk, tests duplicate delivery and reopens the folder on the other backend.
- Import `mdbase-blood/runtime` for the Node SQLite runtime store.

The examples below run directly in the repository.

```js
import { Collection, loadEngine, openDirectory } from './lib/node.mjs';

const engine = await loadEngine();
const folder = openDirectory(engine, 'examples/tasks');
const tasks = new Collection(engine, folder.files);
const note = tasks.read('Tasks/Check permits.md');
const result = tasks.update(note.path, { status: 'done' }, { if_revision: note.revision });
console.log(result.document); // in memory
console.log(tasks.query({ where: 'status == "open"' }).paths);
```

Existing `@mdbase-dev/mdbase` clients can [load Blood through the original package](docs/helpers.md). Use `mdbase.wasm` with the published 0.5.0 API. For the current Core 1.4 rules, `make helpers-module` builds a smaller `current-helpers.wasm` that exports just the package ABI.

In a browser, import `Collection` and `wasmEngine` from [lib/index.mjs](lib/index.mjs), then call `await wasmEngine(await response.arrayBuffer())` with a response for `build/mdbase.wasm`. The module imports no host functions. You supply a map of relative paths to UTF-8 strings. The JavaScript adapter captures time and a random seed when required. Explicit inputs make an invocation repeatable.

- `collection.plan(operations)` returns diagnostics, the resulting records and a map of changed paths to complete replacement text or `null` for deletion.
- `collection.run(operations)` advances its in-memory snapshot if all results and the catalog are valid. `collection.execute(operation)` throws on failure. The convenience methods use `execute`.
- `folder.plan(operations)` binds an edit to a snapshot of the directory. Call the returned `apply()` method to commit that plan once. Reopen the directory for subsequent edits. The host checks the original file bytes again before writing.
- A nested `mdbase.yaml` excludes its entire subtree, even with an invalid config. Directory snapshots and playground folder imports include only an empty string at the nested marker path to preserve the boundary. Never treat a snapshot as a backup of the nested collection. In-memory sessions preserve any supplied child bytes on snapshot export and ignore them while the marker exists.
- The adapters preserve signed 64-bit integers via `bigint` on hosts with lossless JSON support. Unsafe JS integers are rejected. Use the exported `parse` and `stringify` at JSON boundaries.

For repeated reads or queries, keep a [session](docs/sessions.md) open. The async API keeps the parsed records and indexes in Blood between commands. Writes and file notifications can include a snapshot version.

```js
import { openSession } from './lib/node.mjs';

const db = await openSession({ 'hello.md': 'Hello!' }); // or { backend: 'native' } as the second argument
try {
  const { version } = db;
  await db.run({ op: 'update', path: 'hello.md', patch: { status: 'open' } }, { ifVersion: version });
  console.log((await db.query({ where: 'status == "open"' })).paths);
} finally {
  await db.close();
}
```

The [operation wire format](docs/architecture.md) also works without Node. For example, the native executable accepts one JSON request per line on stdin.

```sh
printf '%s\n' '{"op":"collection","files":{"hello.md":"Hello!"},"operations":[{"op":"read","path":"hello.md"}]}' | build/mdbase
```

For repeated typed writes and reads, [keep a planner open](docs/history.md#keep-the-planner-open) with `openHistory` in Node or `openWasmHistory` in a browser. A preview or failed batch rolls back to the previous state. An accepted edit updates the query indexes and returns the changes to persist.

Use `for await (const page of db.pages({ limit: 100 }))` to [continue an ordered query](docs/query.md#continue-an-ordered-query). You can save a bookmark in one engine and resume on the same snapshot in the other.

For selective queries over a large collection, [open an indexed session](docs/indexed.md) with `openIndexedSession` in Node or `library.indexed_session` in Python. Blood generates the SQL and checks which filters can run against the projected keys. The host keeps a disposable table in memory.

For durable edits, [open a local SQLite history](docs/store.md) through `mdbase-blood/store`. A retry key survives process restarts. You can recover a previous body, review conflicts, resume on the other backend and verify the entire log.

Use [record history](docs/history.md) to plan application edits and replay observed changes across renames, conflicts and deletions. The [submission and capture methods](docs/history.md#limit-new-writes) check new documents and generated rewrites against Connect’s size and frontmatter limits. The first example generates an archive in WASM and checks the decisions with native Blood. The second moves a map, rewrites a reference and [switches a note into and out of oversized Markdown storage](docs/files.md).

```sh
node bin/mdbase-blood.mjs history examples/history.json --archive | build/mdbase history -
build/mdbase history examples/files.json --archive | build/mdbase history -
build/mdbase history examples/planner.json
```

[Inspect a CEL query plan](docs/query.md) with `build/mdbase -C examples/tasks explain --where 'status == "open"'` or `db.explain(query)`. The plan shows what a store can safely filter and which data the query needs.

Use [`watch query` or `watch base`](docs/watch.md) to follow edits made by the CLI or another application. Both emit a result at startup and after each observed change batch.

```sh
build/mdbase -C examples/tasks watch query --where 'status == "open"' --select title,priority --sort priority
build/mdbase -C examples/bases watch base Views/Estimates.base --property-types '{"due":"date"}' --limit 1
```

Use `make shared` for the [native library, C header and Python adapter](docs/embedding.md). The Python module uses `ctypes` from the standard library. `make embedding` checks the C and Python callers. [Rust callers](docs/embedding.md#rust) can link the same library directly, with a dependency-free byte interface and an optional JSON collection API. `make rust-embedding` runs the Rust tests and a task example.

## What is implemented

- [App setup](docs/setup.md) with local declaration review, guarded installation, starter notes and upgrades. Try the [reading room](examples/setup) or supply a complete app manifest to `assess-setup`.
- [Contract record reads and edits](docs/contracts.md) through local field aliases, including nested properties and path-stored fields. Try `build/mdbase -C examples/contracts get-contract 'Cards/The Waves.md' demo.reading@1.0.0`.
- [Catalog editing](docs/resources.md) with revision checks and atomic staging of related types, contracts and schemas.
- [Editor operations](docs/blood.md#editor-operations) for full-text substring search, unlinked mentions, tag hierarchies, schema source edits and previews of moved media links.
- YAML frontmatter and Markdown bodies, path and type matching, read defaults, [schema validation](docs/schema.md), lifecycle fields, link resolution, uniqueness, batch plans, revision checks and reference-aware renames.
- CEL expressions and regular expressions, named time zones, query projections, filtering, sorting, grouping, summaries and saved views. A portable subset of [Obsidian Bases](docs/bases.md) supports paged results, whole-view summaries, group positions and optional effective properties.
- Three-way Markdown and field merges, text edits, [type pack installation and upgrades](docs/packs.md), and [reviewed v0.2 migrations with restore](docs/migration.md). The [TaskNotes upgrade suite](scripts/tasknotes.mjs) also checks the standalone app's JSON pack format and preservation of locally named fields.
- Deterministic workflow and interop state transitions. A Node host uses SQLite to exercise retries, leases, recovery and concurrent claims.
- [Finite model checks](docs/models.md) of worker, editor and offline exchange transitions, plus public-client replays on native and WASM.

An optional [Connect planner](docs/connect-planner.md) feeds typed mutations and a read-only state view to Blood. You can run Connect’s own Rust replica with Blood linked into Rust, a native subprocess, WASM or a mixture of devices. This is an isolated integration experiment using a local test log.

For a [hybrid Node addon](docs/connect-planner.md#connects-node-package-with-blood-planning) that keeps Connect’s original SQLite history, use `make node-oracle node-hybrid hybrid-switch`. The switch test makes both clients recover the other's interrupted work. See [10,000-note comparisons](docs/folder-performance.md).

The [linked WebAssembly runtime](docs/linked-runtime.md) tests a gradual migration. Connect keeps its original SDK, replica and SQLite database while Blood plans writes. The two builds took turns opening the same browser database, including interrupted renames with linked notes.

The implementation covers a substantial part of Connect's core. Connect's network protocol, production replica database, authorization services and device integrations remain separate. See [architecture and limits](docs/architecture.md).

## Check the port

```sh
make check
npm test
```

These run locally against the checked-in code and fixtures. For live comparisons, set `CONNECT` to a local mdbase-connect Git checkout containing the pinned commit. The default is `../mdbase-connect`. Rust, Cargo, Python 3 with PyYAML, Git, and the checkout are only needed for reference and conformance work.

```sh
make oracle
make conformance
# Run the real Connect replica and its verifier with the Blood planner.
make replica-oracle replica-bridge
make connect-parity
# Replay typed decisions and run Connect’s planner tests.
make history-bridge typed-plans planner-boundaries
make planner-tests upstream-planner
# Exercise upstream runtime tests and the SDK with the linked Wasm builds.
make planner-host-tests host-planner
make connect-wasm connect-app-wasm runtime-sdk
# Optional verification package from the pinned Blood release.
make models
# Check the v0.1 event and action API against the upstream package.
make interop
# Optional. The newer mdbase-spec revision includes floating date-times.
MDBASE_SPEC=../mdbase-spec make standalone
# Optional official inter-application testbed, including provider process death.
MDBASE_SPEC=../mdbase-spec make testbed
# Optional read-only rehearsal on the 10,000-note fixture.
MDBASE_TEST_VAULT=../mdbase-test-vault make test-vault
node scripts/bench-core.mjs --sizes 1000,10000,50000 --runs 9
node scripts/bench-indexed.mjs --size 50000 --rounds 36
node scripts/bench-pages.mjs --size 50000 --limit 100
node scripts/bench-history.mjs --size 50000 --rounds 15
node scripts/bench-session.mjs --sizes 1000,10000 --runs 12 --workloads read,query,sync,write
node scripts/bench.mjs --rust --sizes 1000,10000 --runs 5 --workloads query,read,validate,links
```

[Saving and reopening 10,000 notes](docs/folder-performance.md) compares the default folder checks with Connect's Rust storage and an embedded Blood planner. The [compiler comparison](docs/compiler-upgrade.md) covers the move from Blood 0.0.26 to 0.0.28, including compatibility, Wasm size and build time. Wasm builds request four workers by default and other targets request two. Set `BLOOD_JOBS` to override both.

[Verification notes](docs/verification.md) describe the independent comparisons, corpus boundaries, performance measurements and remaining differences.

## Licensing

MIT. See [LICENSE](LICENSE), [PORT-LICENSE.txt](PORT-LICENSE.txt), [BLOOD-LICENSE.txt](BLOOD-LICENSE.txt) and [UNICODE-LICENSE.txt](UNICODE-LICENSE.txt). The build keeps the compiler, generated binaries and extracted reference checkout outside version control.
