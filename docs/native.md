# Standalone native CLI

`make native` builds `build/mdbase`. Run it from a terminal or a child process. The directory commands open UTF-8 files, perform the operation in Blood and print compact JSON. A mutation prints its preview unless `--apply` is specified. Session commands only change in-memory state.

Use [`watch`, `watch query` or `watch base`](watch.md) to stream changes from a directory. All three commands run inside the standalone Blood process.

[Inspect a contract](contracts.md) with `get-contract PATH ID@VERSION`. Preview a mapping with `map-contract`. Use `create-contract` and `update-contract` to write through the selected mapping.

[Review a type pack](packs.md) with `assess-pack PACK`, where `PACK` is a directory or a single JSON provision. Preview its exact contents with `apply-pack PACK --assessment-digest HASH`. Add `--apply` to write it.

[Review an entire app setup](setup.md) with `assess-setup APP [--records FILE]`. Keep the JSON output outside the collection. `apply-setup APP --review FILE [--records FILE]` previews the installation. Add `--apply` to commit it.

Use [`build/mdbase exchange`](exchange.md) to queue an offline edit, synchronize downloaded peers and return the log to the browser.

Use `build/mdbase history examples/files.json --archive | build/mdbase history -` to [check an ordered edit log](history.md) without opening a directory. The input can include [attachment metadata](files.md). A verified archive reports `verified: true`. A mismatched receipt reports its zero-based index and exits with code 1.

## Read and query

```sh
build/mdbase --help
build/mdbase -C examples/tasks describe
build/mdbase -C examples/tasks validate
build/mdbase -C examples/tasks read 'Tasks/Print maps.md'
build/mdbase -C examples/tasks query --type task \
  --where 'status == "open"' --sort priority --select title,priority
build/mdbase -C examples/tasks eval 'Tasks/Print maps.md' 'file.backlinks'
build/mdbase -C examples/bases base Views/Estimates.base --property-types '{"due":"date"}'
```

`-C` defaults to the working directory for a named command. Use `--select title,priority` for multiple fields and `--sort=-priority,title` for descending priority and ascending title. Supply `--clock` with a UTC instant to reproduce a query. A missing or invalid record returns an operation result with exit code 1. Invocation errors and directory read failures go to stderr with exit code 2.

Inspect [merge rules and editor conflicts](editor.md#review-and-resolve-a-conflict) with `strategies PATH` and `merge PATH EDITED --base ORIGINAL`. A reviewed `save` can include `--resolution JSON`.

## Preview changes

```sh
build/mdbase -C examples/tasks rename 'Tasks/Print maps.md' \
  'Tasks/Print survey maps.md' --update-refs

build/mdbase -C examples/tasks run - <<'JSON'
[
  {"op":"update","path":"Tasks/Print maps.md","patch":{"status":"done"},"clock":"2026-01-02T03:04:05Z"},
  {"op":"query","where":"status == \"open\"","select":["title"]}
]
JSON
```

The second command returns **Check permits**. The query sees the update in memory. A fresh invocation still sees **Print maps**. The report contains `catalog`, `results`, `valid` and the complete proposed `changes`. Check `valid` before considering any changes. A later failure can leave earlier proposed replacements in the report.

`run` accepts an operation object or an array of operations as inline JSON. Use `-` for standard input. The parser also accepts the replay format's compact mappings. Each invocation uses one wall clock instant and a fresh 32-byte seed per write unless supplied explicitly. `save PATH EDITED --base ORIGINAL` reads two additional files from the process working directory, with `-` allowed for one of them. See [editor saves](editor.md).

See [legacy migration](migration.md) to analyze, approve and undo a v0.2 collection upgrade with `migrate` and `restore-migration`.

## Apply a plan

Use a disposable copy while testing. For example, run these from the project root.

```sh
mkdir -p build
work=$(mktemp -d "$PWD/build/tasks-XXXXXXXX")
cp -R examples/tasks/. "$work/"
build/mdbase -C "$work" rename 'Tasks/Print maps.md' \
  'Tasks/Print survey maps.md' --update-refs --apply
build/mdbase -C "$work" read 'Tasks/Check permits.md'
build/mdbase -C "$work" validate
```

`create`, `update`, `save`, `rename`, `delete` and `run` accept `--apply`. A batch is eligible only if all operations succeeded and the catalog is valid. The `applied` array lists the changed paths. A fresh command recalculates the preview, including time and generated defaults. Pass `--if-revision` with the revision from `read` to reject an intervening edit to that record. For reproducible batches, provide `clock` and `seed` in the write operations.

The writer takes a lock, checks the bytes of every input again and installs the files. New files use mode 0600. Replacements preserve the previous permission bits. The host rejects symlinks, multiply linked originals and writes inside nested collections. Consult [recovery](recovery.md) after an interrupted write or cleanup error. A recorded commit can survive an error during cleanup.

## Keep a collection open

```sh
build/mdbase -C examples/tasks session <<'JSON'
{"action":"run","operations":[{"op":"query","select":["title"],"limit":1}]}
{"action":"sync","if_version":1,"changes":{"draft.md":"Hello\n"}}
{"action":"run","if_version":2,"operations":[{"op":"read","path":"draft.md"}]}
JSON
```

Read one initial `open` reply with the catalog and version, then one JSON reply for each request. The [session protocol](sessions.md) can preview, update and replace the snapshot. Provide clocks and seeds in the operations when needed. Exit or close stdin to discard all changes. A long-running session observes only the changes you supply.

`build/mdbase --session` starts an empty session and expects the caller to provide the first `open` command. No arguments, or `--replay`, reads the [operation log](architecture.md) protocol from stdin.

## Filesystem scope

Use trusted local folders. The scanner follows an explicitly supplied root, skips symlinks inside it and ignores hidden entries and `node_modules`. It reads Markdown, JSON, Bases, configured record extensions and root metadata. A nested `mdbase.yaml` marks a boundary. It contributes an empty sentinel to a snapshot. Neither the child's configuration nor its records are read. Non-portable collection paths, unreadable files, invalid UTF-8, files exceeding the total 64 MiB budget and snapshots above 50,000 files are rejected.

An active or interrupted `.mdbase-blood-txn` blocks opening. The scanner checks the root before and after traversal. This cannot exclude concurrent changes in subdirectories. Use a quiet copy for a reproducible snapshot. The [host tests](../test/native-cli.test.mjs) exercise the executable as a separate process and compare common commands with the Node host.
