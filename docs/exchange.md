# Exchange files from the terminal

The native Blood executable reads trusted JSON files and writes one result to standard output. Give each result a fresh filename. A shell can truncate an input before the command starts if you reuse its name. Each input has a 64 MiB limit. `-` reads one input from stdin.

For a complete file with attachment bytes, use the [backup commands](backup.md). A portable JSON log by itself carries only the attachment descriptors.

## Send an offline browser edit to a native client

Open `build/exchange.html` in Chrome, click **Try an edit & move**, then **Archives**. Download **Field** and **Shared log**. The two files contain the pending edit and the initial history. In a fresh directory with those downloads, set `MDB` to the absolute path of `build/mdbase`.

```sh
set -eu
set -C
"$MDB" exchange inspect creek-field.json
"$MDB" exchange fork creek-log.json terminal > terminal.json
printf '%s\n' '{"op":"update","id":"maps","patch":{"status":"done"}}' |
  "$MDB" exchange edit terminal.json complete-survey - > done.json
"$MDB" exchange sync creek-log.json creek-field.json done.json > report.json
"$MDB" exchange select report.json --only log > return.json
"$MDB" exchange select report.json --only peer:terminal > confirmed.json
```

Load `return.json` under **Archives** and click **Sync both**. The field edit is already confirmed, the terminal has marked the task done and Desk still has its rename. The three changes should appear once each. Save the new log before the terminal reconnects. `set -C` enables the shell's file overwrite guard.

## Start from a folder

```sh
build/mdbase exchange from-folder trip examples/tasks > trip.json
build/mdbase exchange fork trip.json camp > camp.json
printf '%s\n' '{"op":"update","id":"Tasks/Print maps.md","patch":{"priority":2}}' |
  build/mdbase exchange edit camp.json check-map - > edited.json
build/mdbase exchange sync trip.json edited.json --only log > trip-1.json
build/mdbase exchange inspect trip-1.json
```

`from-folder` reads a snapshot. The source directory stays untouched. A fresh history uses each record's path as its initial ID unless an explicit ID was supplied. Subsequent renames preserve that ID. To create an empty log, run `exchange new COLLECTION`. An optional second argument is a JSON [initial state](replica.md), for example `{"files":{"One.md":"one\n"},"ids":{"one":"One.md"}}`.

## Edit the same notes in ordinary folders

On Linux the `peer` command uses Node.js 22.18+ for SQLite and filesystem access, the native executable for locking, and Blood for all planning and replication. Run `make all`. Work with disposable copies. Keep the log and exported files outside either checkout. Each carries previous versions of the notes, including rejected edits.

```sh
set -eu
mdb() { node --no-warnings bin/mdbase-blood.mjs "$@"; }
mkdir survey survey/camp survey/office
printf '%s\n' 'First observation' > survey/camp/Stream.md
mdb -C survey/camp peer init creek camp --apply
mdb -C survey/camp peer sync survey/shared.sqlite --create-only --apply
mdb -C survey/office --native peer join survey/shared.sqlite office --apply

printf '%s\n' 'Water clear' >> survey/office/Stream.md
mdb -C survey/office peer status
mdb -C survey/office peer capture --apply
mdb -C survey/office peer export > survey/queued.json
mdb -C survey/office peer sync survey/shared.sqlite --apply
mdb -C survey/camp peer sync survey/shared.sqlite --apply
cmp survey/camp/Stream.md survey/office/Stream.md
mdb peer log survey/shared.sqlite > survey/log.json
```

`sync` captures outstanding edits first, so `capture` is only needed for an offline save before syncing. `status` shows the stable IDs, unseen outside edits, outstanding requests, conflicts and any work held for review. To queue an explicit mutation, use `peer edit MUTATION_ID FILE --apply` with the same input as `exchange edit`. Use `-` for stdin. Choose a new ID for each new intention. Reusing an ID returns the earlier receipt with `replayed: true`.

To check out a portable log such as the latest **Shared log** download from Creek survey, make a fresh directory, then import and join. This also works for a log from `exchange from-folder`.

```sh
mkdir survey/editor
mdb peer import survey/creek.sqlite creek-log.json --create-only --apply
mdb -C survey/editor peer join survey/creek.sqlite editor --apply
# Edit and save a task in survey/editor using any text editor.
mdb -C survey/editor peer sync survey/creek.sqlite --apply
mdb peer log survey/creek.sqlite > survey/return.json
```

Send `survey/return.json` back through **Archives**, then **Sync both**. Bring future extensions into the same database with `peer import` *without* `--create-only`. Blood checks the entire history. Only an exact continuation of the local prefix is accepted. A retry adds zero entries. The initial import stages a complete, private log before publication. An existing SQLite file is updated in one transaction. Avoid branching the shared log. Queue mutations on separate peers instead.

`status`, `log` and `export` are read-only. Export refuses uncaptured files. Use `peer recover --apply` to finish interrupted work. A held or rejected request produces JSON with `valid: false` and exits 1. Inspect the held requests and copy any edits to keep before choosing `peer accept ID... --apply`. This replaces held files with the logged view and keeps the original requests in the archive. You must name the complete set of held mutation IDs. Invalid arguments, unsafe paths and incompatible archives exit 2. See [folder limits and recovery](replica.md#two-markdown-folders).

## Semantics

- `inspect FILE` replays the entire archive. `visible` includes tentative changes. `confirmed` includes the ordered log only. Inspect `receipts`, `deferred`, `rejections` and `conflicts` before discarding any inputs.
- `fork LOG DEVICE` starts a clean device at the log head. Use a distinct name for each concurrent device.
- `edit PEER ID FILE` accepts a record operation, an array of operations or a mutation object with `ops`. The latter may specify its clock in milliseconds and a 32-byte hex seed. Otherwise the command samples both once. An ID identifies one intent. A retry returns the previous decision and warns on stderr, even if the new arguments differ.
- `sync LOG PEER...` accepts one archive per device. Upload order is argument order. Each peer receives earlier changes before offering its own. Each accepted page is read back before the next decision. Then all peers catch up to the same prefix. `--limit` sets the maximum entries per page, from 1 to 64. It never truncates the exchange.
- The full report has `log`, `peers`, `before`, `head`, `reports` and `conflicts`. Per-device reports list the queue length, new entries and refused intents. The affected device retains a rejected request for review. A refusal can coexist with later accepted changes. `--only log` or `--only peer:NAME` selects a single archive directly when no new refusal needs review. After review use `select REPORT --only ...` to extract verified copies.
- Mixed collections, conflicting histories, corrupt archives, duplicate device names and mutation ID collisions produce errors without a partial result. A valid history does not authenticate the writer. Exchange only trusted files, keep the originals and avoid concurrent writers to the same log.

The same in-memory routine is available in the replay API on both targets. Use `{op:"replica",action:"sync",state:log,peers:[field,desk],limit:16}` or `{op:"replica",action:"fork",state:log,device:"camp"}`. See [offline peers](replica.md) for the wire units and persistent clients.
