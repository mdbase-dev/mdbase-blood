# Exchange files from the terminal

The native Blood executable reads trusted JSON files and writes one result to standard output. Give each result a fresh filename. A shell can truncate an input before the command starts if you reuse its name. Each input has a 64 MiB limit. `-` reads one input from stdin.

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

## Semantics

- `inspect FILE` replays the entire archive. `visible` includes tentative changes. `confirmed` includes the ordered log only. Inspect `receipts`, `deferred`, `rejections` and `conflicts` before discarding any inputs.
- `fork LOG DEVICE` starts a clean device at the log head. Use a distinct name for each concurrent device.
- `edit PEER ID FILE` accepts a record operation, an array of operations or a mutation object with `ops`. The latter may specify its clock in milliseconds and a 32-byte hex seed. Otherwise the command samples both once. An ID identifies one intent. A retry returns the previous decision and warns on stderr, even if the new arguments differ.
- `sync LOG PEER...` accepts one archive per device. Upload order is argument order. Each peer receives earlier changes before offering its own. Each accepted page is read back before the next decision. Then all peers catch up to the same prefix. `--limit` sets the maximum entries per page, from 1 to 64. It never truncates the exchange.
- The full report has `log`, `peers`, `before`, `head`, `reports` and `conflicts`. Per-device reports list the queue length, new entries and refused intents. The affected device retains a rejected request for review. A refusal can coexist with later accepted changes. `--only log` or `--only peer:NAME` selects a single archive directly when no new refusal needs review. After review use `select REPORT --only ...` to extract verified copies.
- Mixed collections, conflicting histories, corrupt archives, duplicate device names and mutation ID collisions produce errors without a partial result. A valid history does not authenticate the writer. Exchange only trusted files, keep the originals and avoid concurrent writers to the same log.

The same in-memory routine is available in the replay API on both targets. Use `{op:"replica",action:"sync",state:log,peers:[field,desk],limit:16}` or `{op:"replica",action:"fork",state:log,device:"camp"}`. See [offline peers](replica.md) for the wire units and persistent clients.
