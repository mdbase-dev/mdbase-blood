# Embedding mdbase in Blood

For durable IDs, exclusive hosting, recoverable editor conflicts or an application sharing a database with the Node library, use [LocalFolder](library.md). This page describes the lighter `Vault` API for snapshots, previews and journaled files.

The [example client](../examples/blood/main.blood) opens a Markdown directory, prepares a query or edit and optionally commits the preview. The compiler sees two distinct packages. There is no Node, Rust, SQLite or service dependency at runtime. Start with a disposable directory.

```sh
make setup
make blood-client
build/blood/notes-cli examples/tasks
build/blood/notes-cli examples/tasks '{"op":"query","where":"status == \"open\"","select":["title"]}'
build/blood/notes-cli examples/tasks \
  '{"op":"rename","from":"Tasks/Print maps.md","to":"Tasks/Map.md","update_refs":true}'
```

The client opens the folder read-only unless its third argument is `--apply`. Supplying two requests in separate invocations creates two independent previews. To bind a write to an earlier read, include `if_revision` or keep a `VaultPlan` alive inside one process.

## Package setup

`make blood-package` stages the source tree without compiling a client. Copy `build/blood/mdbase` to `vendor/mdbase` in your workspace. Preserve the relative path to the small C file for the WASM helper ABI. The compiler version is pinned by `.blood-version`. The source package excludes the terminal program root that provides host services.

```blood
// workspace.blood
Workspace { members: ["app", "vendor/mdbase"] }

// app/package.blood
Package {
    name: "app"
    entry: "app.main"
    ffi: Ffi {}
    deps: [Dep { name: "mdbase", allow_ffi: true }]
}
```

Call the native file interface from a root which provides `std.sys.Host` and `std.os.Libc`. Functions touching disk declare the services they require, and the `mdbase.VaultHost` bundle covers commits. To work without files, use `mdbase.Session` with `command` or the pure `mdbase.replay` function. The [operation protocol](sessions.md) is the same as the other hosts.

```blood
priv fn finish(mut db: mdbase.Vault,edit: mdbase.Value,confirm: bool) -> mdbase.Value
    needs { mdbase.VaultHost } fails { mdbase.CliError } {
    let draft = db.prepare(edit)?
    if !confirm || !draft.valid() { return draft.result() }
    db.commit(move draft)?
}
```

## Directory behavior

- `Vault.open(path)` reads the directory, builds the catalog and indexes the accepted notes. Set the second argument to `true` to refuse writes. `Vault.closed()` gives a placeholder for an app with no open document. `text(path)` distinguishes a missing file from an empty one. `source(path)` returns the empty string for either. `snapshot()` makes a full copy of the accepted text.
- `ask` and `prepare` take one operation or an array. Results include `valid`, `results`, `changes` and the catalog. A batch shares a clock unless supplied explicitly. Writes can take explicit seeds. Read and inspect the proposed result freely. The draft keeps a separate copy of the replacement bytes.
- `commit(move draft)` checks the open handle and version. Invalid plans return diagnostics. Valid changes go through the [native journal](recovery.md). `apply` combines prepare and commit. The reply includes `written` paths on success. `put_file` and `put_files` are for explicit edits to setup resources, Bases and JSON files in a trusted application. These calls check the resulting catalog. Use record operations for ordinary Markdown.
- A write checks every admitted path, its stamp and its bytes under the writer lock. A new incoming link or an unrelated edit invalidates a draft. Ordinary in-place edits reread the written files and update the resident indexes. Structural edits rescan immediately. If post-commit observation fails, the receipt has `refresh_error`. Use `requires_refresh()` and `refresh()` before issuing further edits. An error during journal cleanup can also follow publication. Inspect the journal before retrying.
- `poll()` reports a version change. `events()` returns the observed events. By default a change to the set of files must last one second. `settling()` reports a pending observation. A caller can supply a delay in nanoseconds to `events`. Ordinary polling reuses unchanged file stamps for up to thirty seconds. `refresh()` forces a complete observation. `take_in(path)` checks the relative path and then reads the entire directory, including related edits. A rejected catalog leaves the last accepted view in memory.
- The handle does not hold an exclusive lease across calls or maintain durable IDs. Independent editors can write during a transaction. It is possible to observe a partially installed batch from another process. Use the [local library](local.md) for hosted collections with persisted identities and competing versions. The native scanner's [limits](architecture.md#current-limits) also apply here.

The [external consumer tests](../examples/blood/checks.blood) use real files. They exercise stale or cross-instance drafts, a new backlink between preview and commit, invalid batches and catalogs, nested collections, CRLF, asset updates and reopen. Run `make blood-embedding`. Node creates the disposable fixture and independently checks the resulting bytes.

## Editor operations

```sh
build/mdbase -C examples/tasks search maps --limit 20
build/mdbase -C examples/tasks mentions maps --except 'Tasks/Print maps.md'
build/mdbase -C examples/tasks tags
echo '{"records":{"Tasks/Print maps.md":"Maps.md"},"attachments":{}}' |
  build/mdbase -C examples/tasks relinks -
```

The commands are read-only. In Blood use `v.search(words,limit)`, `v.mentions(except,names,limit)`, `v.tags()`, `v.views()` and `v.relinks(recordMoves,fileMoves)`. For links, the normal rename operation already handles incoming references to records. The extra suggestions cover outgoing relative links and links to moved sidecars. Check suggestions before use. `relinked(body,destinationPath,edits)` rewrites actual Markdown links in a single pass, leaving inline code untouched. It does not move files or write frontmatter.

Both portable targets also take one-shot requests of the following form through [replay](../src/editor.blood).

```js
const {hits} = engine({op:'editor',action:'search',files,terms:['maps','field'],limit:10});
const {match} = engine({op:'editor',action:'find',source:'Straße',word:'STRASSE'});
// match is {start:0, end:7, text:'Straße'}
```

| Action | Input and output |
| --- | --- |
| `search` | `files` and `terms`. All substrings must occur in the body. Return one hit per note around the first term. |
| `mentions` | `files`, `terms` and an optional `path` to exclude. Find unlinked names in prose. Skip code, links, URLs, email, tags and the first H1. Names shorter than two folded bytes are ignored. |
| `tags` and `views` | `files`. Include parent tags and list each matching note once. View discovery includes ordinary `.base` files. Execution still requires the appropriate data contract. |
| `relinks` | `files`, `records` and `attachments`, with each move mapping an old path to a new one. Return suggested `edits` and affected `bodies` keyed by destination. |
| `find` | `source` and `word`. Unicode case folding by default. With `ascii:true`, only fold ASCII and optionally start at byte `from`. |
| `mentioned` | `source` and `terms`. Return the first matching whole name in this body, preferring the longest at a shared start. |
| `definition` | `source`. Read definition fields. Include `key` and `value` to preview a field replacement while preserving surrounding text. |

Offsets are UTF-8 bytes with exclusive ends. `start` and `end` refer to the original body or buffer, while `a` and `b` refer to the returned excerpt. A folded match must end on a scalar boundary of the original text. Converting these positions to UTF-16 is the host editor's responsibility. These helpers implement a Markdown profile and make suggestions. They do not constitute a complete Markdown or natural language parser.

## Native application check

`make desktop-client` is optional on Linux. It expects a local checkout of `mdbase-desktop-blood` at `../mdbase-desktop-blood` and the unpacked wgpu-native directory used by that project. Override `DESKTOP` and `WGPU` to change their locations. The [driver](../scripts/test-desktop-client) extracts only the pinned application, UI libraries and example files. It excludes the independent UI guide executable, which requires its own program root. It supplies the staged engine as the app's `mdbase` dependency. The original checkout stays untouched.

At `b002059009cb2e4e3d54b542ffb3c32653ec9361` the application passed its 29 tests. Its own headless write probe ran without a daemon in a disposable home. It loaded 104 records across five types, executed both views, edited and restored a comment, refused a stale revision, then created, moved and deleted another record. The final tree matched the original byte for byte. If the Rust oracle and native CLI are present, the driver also compares record validation, types, resolved links and structured diagnostics. All 104 matched, including three warnings about the `document` link's expected type. This checks the application data paths only. It does not exercise window rendering or real user data.

## Timing the native interface

Run `make blood-bench` to generate and delete fresh 1,000 and 10,000 task folders. The compiled [Blood client](../examples/blood/bench.blood) checks the result of each operation and measures elapsed time. The [host](../scripts/bench-vault.mjs) verifies the final file independently. The search stops at ten results and the filtered page at 25. This is a synthetic local workload.

On Linux x86-64 with a memory-backed filesystem, three interleaved runs of the 10,000 task fixture reduced the median of the per-run median commit times from 273 ms to 104 ms. The earlier implementation read every file before locking, again under the lock and a third time after publication. The current implementation retains the locked verification and checks the installed content of each updated note. Warm filtered queries and previews both stayed below a millisecond in those runs. Disk latency and the number and size of notes will affect these measurements.
