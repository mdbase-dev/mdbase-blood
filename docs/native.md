# Standalone native CLI

`make native` builds `build/mdbase`. Run it from a terminal or a child process. The directory commands open UTF-8 files, perform the operation in Blood and print compact JSON. They never commit to disk. Use the [Node host](recovery.md) to apply a change through its journal.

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
