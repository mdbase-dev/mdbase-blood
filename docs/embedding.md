# Embedding the native library

Run `make shared` to compile a C-compatible library and its matching `build/mdbase.h` header. `make embedding` also compiles the C consumer and runs the Python tests. The Linux build produces `build/libmdbase.so`. On macOS the target names the library `build/libmdbase.dylib`. The verified host is Linux x86-64.

This uses the same Blood entry points as the import-free WebAssembly build. All content crosses the boundary as UTF-8. The library has no knowledge of your file tree or application credentials. An in-process runtime failure can affect your application. For additional isolation use the [native subprocess](sessions.md) or a dedicated worker.

For persistent folders on Linux, [the SQLite-enabled library](library.md#c-and-python-in-the-same-process) exports this same interface plus the hosted API. Only that build can open your files.

## Node.js

On Linux, `make node-embedding` builds and tests a small Node-API 8 binding against the C header. It needs a C compiler and the Node headers. Set `NODE_INCLUDE` to the directory containing `node_api.h` if it lives outside the Node installation. `make package NODE_BINDING=1` includes the pair in the local tarball. No installer runs on the consumer machine.

```js
import {openEmbedded} from 'mdbase-blood/embedded';

const host = openEmbedded();
const db = await host.openSession({'A.md':'---\npriority: 2\n---\nWalk\n'});
try {
  console.log((await db.query({where:'priority == 2'})).paths);
} finally {
  await db.close();
}
```

The module exposes the same `engine`, `openSession`, `openHistory`, `openReplica` and `openReplicaLog` interfaces as the other transports. `zipBackup(bytes)` reads a verified [backup](backup.md) and produces a ZIP synchronously. `openEmbedded()` loads `build/mdbase-engine.node`, which resolves the adjacent `libmdbase.so`. An absolute path or file URL can supply a different matching pair. This pair serves the in-memory engine. The [Connect collection addon](library.md) has a different API and uses the SQLite-enabled library.

Each Node worker enters its own Blood thread and owns its handles. `close()` releases a handle immediately. An environment cleanup hook retires remaining handles before the worker exits. Every session command executes once, even for a large readback. Inputs are local, non-shared byte arrays. Requests have a 128 MiB limit plus the envelope for a binary backup. Replies have a 256 MiB limit. Treat a failed transport as terminal and reopen a known checkpoint. Although sessions have a promise API, the binding runs on the calling thread. Keep expensive operations in a dedicated worker, or use the native subprocess if isolation from native crashes matters.

## Rust

The [Rust crate](../bindings/rust) wraps the generated ABI. Run `make rust-embedding` for the integration tests, Rustdoc examples, Clippy and a [task example](../bindings/rust/examples/tasks.rs). The example links the shared library, opens two tasks, previews an update, commits it, then checks a CEL query.

For a sibling application use a local path dependency. The `json` feature enables the collection wrapper and `Session::call`.

```toml
[dependencies]
mdbase-blood = { path = "../mdbase-blood/bindings/rust", features = ["json"] }
serde_json = "1"
```

```rust
use mdbase_blood::Collection;
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut db = Collection::open(json!({"Map.md": "---\nstatus: open\n---\n"}))?;
    let observed = db.version();
    let update = json!({"op":"update", "path":"Map.md", "patch":{"status":"done"}});
    let preview = db.plan(vec![update.clone()])?;
    let saved = db.run_if(observed, vec![update])?;
    assert_eq!(saved["changes"], preview["changes"]);
    println!("{}", db.snapshot()?["files"]["Map.md"]);
    Ok(())
}
```

`plan` and `run` accept operation lists. A failed batch leaves the source map and version untouched and returns `CollectionError::Rejected` with the complete reply. `execute` returns one operation result. Use `sync` to ingest replacements, deletions and optional timestamps. Supply clocks and seeds on operations whose results depend on time or randomness. All changes are in memory. The host owns durable storage.

For raw commands use `Session::new()?.command(json)`. The dependency-free path also offers `exchange` and `exchange_into` for UTF-8 bytes. It preserves the JSON representation across the boundary, including large counters. Raw methods return an ordinary reply on domain rejection. Use [history](history.md), [replica](replica.md#resident-peers) and [planning](connect-planner.md) actions on their own sessions. `Engine::replay` and `Engine::helper` call the stateless exports.

- Each engine or session keeps its originating thread registered until the last one drops. Use an independent engine on each thread. A compile-fail test guards against accidentally making a session transferable. Avoid mixing independently managed copies of the native runtime on one thread.
- The default response limit for Rust is 128 MiB. Set `Engine::with_reply_limit` before making sessions. The cap applies to the response copy and does not bound the internal allocations of the engine. Once an issued command fails at the transport boundary, discard the handle. It is unsafe to assume the command did nothing.
- Cargo looks under `build/` by default. Set `MDBASE_BLOOD_LIB_DIR` to a directory with a matching library for a relocated crate. The build script makes that library available to Cargo tests and examples. For deployment, include the shared library on the dynamic loader's search path. For a local Linux run use `LD_LIBRARY_PATH="$PWD/build" build/rust-tasks` after `make rust-embedding`. Only load trusted builds.

## Python

For larger collections with changing filters, `library.indexed_session(files)` adds an [optional SQLite index](indexed.md#python). It has the same command and context-manager interface as `library.session(files)`.

The [Python adapter](../bindings/python/mdbase_blood.py) needs Python 3.10+ and its standard library. From the project root run the following after `make shared`.

```sh
PYTHONPATH=bindings/python python3 - <<'PY'
from mdbase_blood import Library

files = {"tasks/one.md": "---\nstatus: open\n---\nWalk the trail."}
engine = Library()
with engine.session(files) as db:
    print(db.query(where='status == "open"')["paths"])
    before = db.version
    change = {"op": "update", "path": "tasks/one.md", "patch": {"status": "done"}}
    draft = db.plan(change, if_version=before)
    if draft["valid"]:
        result = db.run(change, if_version=before)
        if result["valid"]:
            print(db.snapshot()["tasks/one.md"])
PY
```

`library.history(data)` accepts either a parsed [history input](history.md) or an archive. Set `archive=True` to emit a normalized archive. The default response includes `verified`, `state` and `entries` on success. A rejected replay includes an error and no state. [Attachment descriptors](files.md) use ordinary Python integers up to `2**64 - 1` for byte counts and epochs.

Outside this tree use `Library("/absolute/path/to/libmdbase.so")`. A fixed clock and random seed generator can be passed as the `now` and `seed` keyword arguments to `session`. Each must return a string, respectively an ISO UTC timestamp and 64 hexadecimal digits. A new plan or run gets fresh inputs by default. Place `clock` and `seed` on an operation to replay it exactly.

`plan`, `run`, `sync` and `observe` return the complete response. Check `valid` before using a result. `execute` and the convenience methods raise `MdbaseError` on a rejected operation. Its `reply` includes the diagnostics. Session writes affect memory only. `snapshot()` exports the current files. `observe(changes, previous_ids=..., file_ids=...)` imports a complete [observation window](watch.md) in one call. `Library.replay_bytes` runs an operation log including its result digest.

Use a `with` block or explicitly `close()` every session on the thread that created it. The adapter counts active clients of the same library per thread, including nested sessions. A thread can open its own session. Avoid sharing a session between threads or carrying open handles across a process fork.

### Keeping a planner open

Use `open_history` for a live [typed write planner](history.md). Its `preview`, `submit`, `capture` and `extend` methods run against one Blood state. Only successful mutations advance the version. An application can persist the checkpoint and reopen it. Keep the ordered mutations and receipts separately if you need a verifiable log.

```python
from mdbase_blood import Library

lib = Library()
with lib.open_history({"files": {}, "mtimes": {}}) as history:
    create = {"op": "create", "id": "n", "path": "n.md", "body": "Hello\n"}
    draft = history.preview(create, clock_ms=1767225600123)
    assert history.version == 0
    receipt = history.submit(create, clock_ms=1767225600123, if_version=0)
    assert receipt == draft
    saved = history.checkpoint()

with lib.open_history(saved) as history:
    print(history.holder("n"))
    for page in history.pages(select=["file.mtime"], limit=25):
        print(page["results"])
```

Both session types expose `query`, `explain`, `profile`, `index_keys`, `page`, `pages` and `execute_base`. For an ordinary session, `session(files, mtimes=times)`, `sync(changes, mtimes=delta)`, `observe` and `snapshot_with_times` preserve [modification observations](query.md#capture-modification-times). Use `page(after=cursor, **query)` to continue from a saved bookmark. `pages` pulls sequentially and captures the clock only for the first request.

## C and other native callers

Include the header produced alongside the exact library you link. [The C test](../test/embedding.c) is a complete caller. These are the ownership rules for this build.

1. Register the host thread with `blood_thread_enter()`. Zero indicates success. Create the opaque session with `mdbase_session_new()`. Keep the returned nonzero 64-bit value on this thread.
2. Send an `open` command, then the [session commands](sessions.md), using `mdbase_session_command`. Pass a readable byte slice and its length. The result gives the response size in bytes. The library retains the reply until the host collects it or closes the handle.
3. Allocate a separate output buffer and call `mdbase_session_output`. A short buffer receives no data. The function returns the required size and retains the reply for another copy attempt. No NUL terminator is added. **Only retry the output call** when copying a session reply.
4. Check `blood_last_trap_code()` immediately after an exported call on the same thread. A nonzero value signals a runtime failure. A zero result from a command with no trap indicates a refused call, for example an invalid handle or an outstanding reply. Application-level errors have normal JSON replies with `valid:false`.
5. Release each live session once with `mdbase_session_close` and then call `blood_thread_leave()` after the last client on this thread.

`mdbase_replay` accepts an operation log and a caller-owned destination. It is stateless and may be called again if the first buffer was too small. Input and output spans must be disjoint and remain valid throughout each call. The C ABI is experimental. Regenerate the header when upgrading Blood.
