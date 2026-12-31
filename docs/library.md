# A native folder host

`LocalFolder` is the implementation of the [local collection API](local.md) for a Blood program. It owns the writer lock, host announcement, directory scanner, in-memory records and indexes, recovery journal and persistent identities. A narrow [C adapter](../bindings/host/sqlite.c) binds parameterized SQL, passes back scalar values and manages SQLite handles. The [Blood host](../bindings/host/src) decides which rows to read, what to commit and how to recover.

Use a fresh directory on a trusted local Linux filesystem. This is experimental. Back up Markdown and the hidden state before trying an existing collection. As with the Node host, the database contains a **plaintext copy** of the last accepted source, including versions of notes held after an edit conflict.

## Try the executable

Build on Linux with the ordinary Blood prerequisites and SQLite development headers and library. The executable requires the system SQLite shared library. The regular `make all` CLI and WebAssembly module have no SQLite dependency.

```sh
make setup
make native-library
bin=build/mdbase-local
folder=$(mktemp -d ./field-notes-XXXXXXXX)
"$bin" -C "$folder" init --name "Expedition" --timezone UTC
"$bin" -C "$folder" --apply batch - <<'JSON'
{"ops":[
  {"op":"create","path":"Camp.md","frontmatter":{"region":"East","n":1}},
  {"op":"create","path":"Plan.md","body":"Meet at [[Camp]].\n"}
]}
JSON
"$bin" -C "$folder" query '{"query":{"where":"region == \"East\""}}'
"$bin" -C "$folder" --apply apply \
  '{"ops":[{"op":"rename","target":"Camp.md","to":"Ridge.md","updateRefs":true}]}'
"$bin" -C "$folder" get '{"target":"Camp.md"}'
cat "$folder/Plan.md"
```

The old name resolves to `Ridge.md`. The plan now points to `[[Ridge]]`. Each command reopens the database. A successful result is wrapped in `{"ok":...}`. A rejected command returns `{"error":...}` and exits with status 1. `init` creates the configured collection and guide when the config is absent. `--apply` authorizes `apply`, `batch` and `resolve_hold`. Without it these commands are refused. Even a read opens and hosts the collection, can complete recovery, and refreshes local state. Use the [unhosted CLI](native.md) for a preview or inspection without opening this database.

On Linux you can use `BLOOD_THREADS=4 build/mdbase-local -C "$folder" --apply serve` to split the full pre-commit check and the [first broad read](folder-performance.md#first-sorted-page) across workers. This also works with `mdbase-data serve --stdio`. A budget of `4` also overlaps [small file reads on startup](folder-performance.md#reading-the-folder-on-startup). Only `2` and `4` opt in. Leave the variable unset to run serially. The readers divide the files between them and verify the same bytes and identities as a serial check. From Node, `Collection.open(folder,{backend:'standalone',threads:4})` sets the budget just for that process. Choose `1` to force serial execution even with a different inherited setting. Omit `threads` for the in-process backends. This setting leaves `write_check` unchanged. It costs some extra CPU and may help on [large folders](folder-performance.md#concurrent-checks-before-a-save). The in-process C library and its Node, Python and Rust callers use the serial provider.

## Keep a host open

`serve` prints one initial `{"ok":"/absolute/root"}` line. Then send one UTF-8 JSON object per line to stdin and read one reply per line from stdout. EOF closes the folder. An invalid frame gets an error reply without ending the stream. Each input frame is limited to 128 MiB. Reserve standard output for the protocol. Never blindly retry an unanswered write after a transport failure. Reopen the folder and inspect the accepted revision first.

```sh
build/mdbase-local -C "$folder" serve <<'JSON'
{"name":"get","input":{"target":"Camp.md"}}
{"name":"links","input":{"target":"Ridge.md"}}
{"name":"changes"}
{"name":"rescan"}
{"name":"scan_report"}
JSON
```

| Command | Input |
| --- | --- |
| `root`, `types`, `catalog`, `validate`, `status`, `scan_report`, `holds`, `rescan` | Omit or send `{}`. |
| `get`, `document`, `links`, `validate_one` | `{"target":{"id":"..."}}` or `{"target":"Plan.md"}` |
| `query` | `{"query":{"types":["task"],"limit":25}}` |
| `apply`, `batch` | `{"ops":[{"op":"update","target":"Plan.md","set":{"done":true},"ifRevision":"sha256:..."}]}` |
| `changes` | Send `{}` for a cursor, then `{"cursor":"..."}`. A reset means reread the collection. |
| `settle` | `{"maxWaitMs":5000}` to allow pending disappearances to settle after a rescan. |
| `resolve_hold` | `{"id":"...","how":"use","text":"..."}` or a [resolution](local.md#editors-and-moves). |

Use `--init '{"timezone":"UTC"}'` with `serve` to initialize a missing collection on startup. Direct initialization defaults to UTC. `--timezone` controls the time zone for calls. `--state-dir` selects the identity directory. `--constrained` reduces the collection budget to 10,000 files and 16 MiB. The default is 100,000 files and 64 MiB. The default checks the complete observed folder. `--write-check events` enables [notification checks](recovery.md#hosted-folder-save-checks) on Linux. `--write-check targets` checks the edited files and known resources. `--take-over` can replace an announcement if the kernel lock is free, even for a host that only advertises itself through the descriptor. Confirm the other application is closed first.

## Link it into a Blood application

`make library-package` stages the dependency in `build/library/mdbase` with no process entry point. `make library-client` also builds [fieldnotes](../examples/blood-library/main.blood) as a different package and tests its actual writes in a disposable folder.

```sh
make library-client
parent=$(mktemp -d ./walk-XXXXXXXX)
build/library/example "$parent/demo" --demo
build/library/example "$parent/demo"
```

Use `Dep { name: "mdbase", allow_ffi: true }` in the consumer [manifest](../examples/blood-library/package.blood). The application supplies `std.sys.Host`, `std.os.Libc` and `mdbase.LocalSql`, plus a task provider. Use `std.tasks.PoolTasks` as in the example or `std.tasks.Tasks.Deterministic` for a serial host. A linear `LocalFolder` must be closed exactly once. Register cleanup as soon as open succeeds.

```blood
priv fn lookup(root: str) -> mdbase.Value needs { mdbase.LibraryHost } fails { mdbase.CliError } {
    let folder = mdbase.LocalFolder.open(root,mdbase.obj())?
    defer mdbase.close_folder(move folder)
    folder.get(mdbase.string("Plan.md"))
}
```

The options object accepts `init`, `state_dir`, `take_over`, `constrained`, `write_check`, `state_journal`, `commit_mode`, `preserve_order` and `timezone`. See [SQLite decisions for single edits](recovery.md#sqlite-decisions-for-single-edits) for the optional commit protocol and recovery instructions. A failed open raises `CliError`. Call `mdbase.library_failure(error)` to obtain the wire error. Methods return an `ok` or `error` envelope, so a missing record (`ok: null`) remains distinct from a failed lookup. The [convenience methods](../bindings/host/src/methods.blood) take a path, ID object or previously read record as the target. Pass `mdbase.obj()` for empty options. Keep handles on the opening thread. The adapter has 32 connection slots per thread. Close the handle before moving a folder or switching hosts.

## C and Python in the same process

`make library-shared` builds the Linux library `build/libmdbase_local.so` and generates `build/mdbase_local.h`. This library includes the original [embedding calls](embedding.md) alongside four folder functions. Link one library per application and use the matching header. It requires system SQLite. `make library-embedding` runs the C and Python folder tests.

From the checkout, set `PYTHONPATH=bindings/python`. There are no third-party Python dependencies.

```python
from pathlib import Path
from tempfile import TemporaryDirectory
from mdbase_blood import Library, MdbaseError

host = Library.with_folders()
with TemporaryDirectory() as work:
    path = Path(work) / "road"
    with host.open_folder(path, init={"timezone": "UTC"}) as db:
        row = db.create("Route.md", frontmatter={"distance": 20})
        saved = db.update(row, set={"distance": 31}, if_revision=row["revision"])
        try:
            db.replace(row, "stale", if_revision=row["revision"])
        except MdbaseError as error:
            assert error.code == "conflict"
        else:
            raise AssertionError("Expected a stale write to fail")
    with host.open_folder(path) as db:
        assert db.get(row)["revision"] == saved["revision"]
        print(db.query(where="distance > 25")["records"])
```

Use a `with` block or close explicitly on the opening thread. Records, issues and envelopes are dictionaries. Python methods use snake case, including `update_refs` and `if_revision`. Pass wire keys such as `ifRevision` inside `batch` operations. `call(name, params)` returns the unwrapped result. `MdbaseError.reply` retains the original error envelope. A lost reply can follow a committed edit. Check the file after reopening.

For C see [the executable test](../test/library.c). Follow the thread registration and trap rules in [the C guide](embedding.md#c-and-other-native-callers). Never send a live handle to another thread.

1. Pass UTF-8 JSON `{"root":"path","options":{"init":{}}}` to `mdbase_local_open`. Omit `init` to require an existing collection. Every nonzero handle owns an opening reply, including failed opens.
2. Get the required byte length with `mdbase_local_output(handle, NULL, 0)`. Copy into a sufficiently large buffer using the same call. The bytes contain one JSON object without a NUL terminator. A short destination remains untouched and the reply stays pending.
3. After a successful open, send a frame such as `{"name":"get","input":{"target":"Route.md"}}` with `mdbase_local_command`. Its return value gives the reply length. Retrieve the reply as above. Calling again while a response is pending returns zero and leaves the original reply available. Commands can write to disk.
4. Call `mdbase_local_close` exactly once on each owned handle, including after a failed open. Closing can discard an outstanding reply. It does not undo committed changes.

Zero from open or command signals an ABI failure. Check `blood_last_trap_code()` after each exported operation before interpreting the result. Use a worker process for failure isolation.

## Embed the folder host in Rust

Build `make library-shared` on Linux. In an adjacent Rust application, use the [collection client](../bindings/collection). Set `MDBASE_BLOOD_LIB_DIR` during compilation to select another directory with the matching shared library.

```toml
[dependencies]
mdbase = { path = "../mdbase-blood/bindings/collection" }
```

```rust
use mdbase::{Collection, Create, InitOptions, Query, Update};

fn main() -> mdbase::Result<()> {
    let db = Collection::init("camp", InitOptions::default())?;
    let first = db.create(Create::at("Route.md").field("distance", 20))?;
    let row = db.update(
        Update::at(&first).set("distance", 31).if_revision(first.revision)
    )?;
    let page = db.query(Query::all().filter("distance > 25"))?;
    assert_eq!(page.records[0].id, row.id);
    db.try_close()
}
```

Use a fresh folder for the example. The loader needs `libmdbase_local.so` and system SQLite. Set `LD_LIBRARY_PATH` to the absolute build directory or provide an appropriate loader search path when distributing an executable.

`Collection` runs all calls on the opening thread and releases its lease on drop. A second live owner receives `Error::AlreadyHosted`. A guarded edit using a previous revision returns `Error::Conflict`. After an external change call `rescan`. A cursor from before a restart returns `reset`, so reread current state before continuing. `catalog()` gives a typed summary at the last refresh. The full Rust Core catalog and its internal APIs are outside this client. `call` also accepts the raw folder commands. `client(name,version)` is compatibility metadata and does not create a network identity. See [client tests](../bindings/collection/tests/client.rs) for atomic batches, held saves and link rewrites.

The underlying [mdbase-blood](../bindings/rust) crate adds `Engine::open_folder` with the `folder` feature. It returns a session and a JSON greeting. Check the greeting and drop a rejected handle before doing anything else. Use the same instance of the binding for folder and in-memory calls.

## Run an existing application

With the pinned [Connect checkout](connect-planner.md#reproduce-the-experiment) available, the following builds take place in a separate test directory. No source changes are required in Connect.

```sh
make library-rust
make library-rust-upstream
make node-oracle
make library-addon-parity
```

- `library-rust` checks the ABI and typed client in this repository, including Clippy. Its engine dependency is the Blood shared library.
- `library-rust-upstream` checks Connect's six public collection tests and runs its original Rust quickstart. The tests have three adaptations. They verify the Blood index location, refer to this crate's `HostKind` and assert the configured test-machine zone directly in the YAML. The upstream example source is unchanged.
- `library-addon` builds the original `mdbase-node` addon and links it against the new client. It writes `build/mdbase-blood.node` beside `libmdbase_local.so`. Keep both files together. The Linux loader searches the directory of the addon.
- `library-addon-parity` runs the original npm tests and compares public calls against a separately loaded, original Rust engine. `library-addon-race` also exercises the process lock and simulated crashes with both addons present.

For a local application using the matching Connect Node entry point that supports `MDBASE_NATIVE`, set that variable to the **absolute** path of `build/mdbase-blood.node` before the first operation. This is an opt-in native loader override. It does not replace the WebAssembly file in an installed package. The published helpers-only npm tarball used in some tests does not expose a `/node` entry point.

A Rust builder or Python dictionary keeps field insertion order. The stock Node addon orders JSON object keys lexically, so its build uses the `node-maps` compatibility feature. Native C and Blood programs can request `"preserve_order":true` at open. The option affects newly emitted fields. Existing YAML layout remains subject to the [writer rules](architecture.md#read-and-write-paths).

## Use the same store from Node

```js
import {Collection} from 'mdbase-blood/local';
const db = await Collection.open('travel', {backend:'standalone'});
try {
  await db.rescan();
  console.log(await db.query({where:'copies > 0'}));
} finally {
  await db.close();
}
```

The adapter starts one `mdbase-local` process per collection. With `backend:'wasm'` or `'native'`, Node owns the filesystem and SQLite work. All three support the same [local database](local.md#ingestion-and-local-state) including the v4 SDK receipt and v5 attachment upgrades, journal format, accepted document cache and held versions. The upstream JS package can use `MDBASE_BLOOD_BACKEND=standalone` with the same local adapter. This private database is separate from the Connect daemon's replica database.

## Refreshing a live view

Use `rescan` after an external change. A healthy host with a complete previous scan checks the complete set of names and the device, inode, size, modification and change times of files. It rereads changed inputs. Up to 1,000 in-place note edits can be applied directly to the live planner. New names, disappearances, layout changes, active holds, unreadable notes and larger batches force full reconciliation. If the planner advances and the database fails, the handle refuses further calls until close and reopen. The default save always reads the current bytes of the folder, including sources whose stamps are unchanged.

The [SQLite journal option](recovery.md#choosing-the-sqlite-journal) also works from Blood, C, Rust and Python. It selects how to persist SQLite transactions. The file journal remains enabled.

## Failure behavior and checks

Each write first prepares a file journal and a pending SQL row. The row contains the transaction ID, expected old and new hashes for each affected path, the identity changes to apply, and a checksum of the ID and payload. A durable commit marker distinguishes rollback from roll-forward. When the active journal is gone, the host compares the complete set of affected files with both sides before inferring a decision. A mismatch or damaged checksum stops recovery and leaves the pending evidence intact. Do not delete the database or run an unrelated writer to force progress. Preserve a copy of the directory and sidecars before investigating. The [journal limitations](recovery.md) apply.

- `make library-tests` checks native source, the separate client, the public Node API, path and store handling, and interrupted transactions. Its probe uses the real filesystem layer plus [test-only SQLite wrappers](../bindings/host/test/host_probe.h). Production builds omit both interruption hooks.
- `make library-read-races` is part of `make library-tests`. A Linux-only [test helper](../bindings/host/test/read_barrier.c) pauses a read in the normal executable while another process replaces or edits a file. It checks [open and publication](folder-performance.md#checking-a-whole-folder-with-fewer-path-lookups).
- `make library-race` runs competing native, WebAssembly and standalone hosts. Add a built Rust reference with `node --no-warnings scripts/local-race.mjs --standalone --reference`.
- `make library-parity` requires the same pinned [Node reference](local.md#try-the-existing-javascript-package) as `make local-parity`. It runs the upstream tests and compares public results and all visible file bytes against Rust.
- `node --no-warnings scripts/bench-local.mjs --backend standalone --size 10000` measures reads, queries, rescans, edits and reopen on a disposable folder. Use `--vault` for a migrated copy of the sibling fixture.
