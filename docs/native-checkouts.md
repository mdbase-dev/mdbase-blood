# Two folders on an offline log

The [Blood folder host](library.md) can manage a private copy of a collection on each device. Edit Markdown with an ordinary editor, queue the changes, then use one [SQLite log](native-peers.md) to exchange them. These commands work on Linux with the optional `mdbase-local` executable. All writes require `--apply`. Use disposable copies and a separate local log file.

## Try a move and an edit

Run the following in the project directory. Use a fresh example directory each time.

```sh
make native-library
mkdir -p fieldwork/camp
printf '%s\n' '---' 'title: Creek' '---' 'First' 'Middle' 'Last' >fieldwork/camp/Walk.md
field_checkout() { build/mdbase-local checkout "$@"; }

field_checkout init fieldwork/camp '{"collection":"creek","device":"camp"}' --apply
field_checkout sync fieldwork/camp '{"log":"fieldwork/log.db","create":true}' --apply
field_checkout join fieldwork/desk '{"log":"fieldwork/log.db","device":"desk"}' --apply

mv fieldwork/camp/Walk.md fieldwork/camp/Ridge.md
printf '%s\n' '---' 'title: Creek' '---' 'Camp on the ridge' 'Middle' 'Last' >fieldwork/camp/Ridge.md
printf '%s\n' '---' 'title: Creek' '---' 'First' 'Middle' 'Shelter by the falls' >fieldwork/desk/Walk.md

field_checkout status fieldwork/camp
field_checkout capture fieldwork/camp --apply
field_checkout sync fieldwork/camp '{"log":"fieldwork/log.db"}' --apply
field_checkout sync fieldwork/desk '{"log":"fieldwork/log.db"}' --apply
field_checkout sync fieldwork/camp '{"log":"fieldwork/log.db"}' --apply
field_checkout query fieldwork/desk '{"where":"title == \"Creek\""}'
diff -r --exclude=.mdbase fieldwork/camp fieldwork/desk
cat fieldwork/desk/Ridge.md
```

Both copies should have `Ridge.md` with both new lines. The two heads reach sequence 2. Writing directly to the moved file preserves its filesystem identity. An editor that moves and replaces a file in a single unobserved step can lose that evidence. Use an explicit rename with `update_refs` when other documents should change along with it.

`init` adopts the current visible files. `join` needs an empty target and a fresh device name. Keep the log outside each checkout. Paths to the log are relative to your working directory. To move data between disconnected machines use [portable archives](native-peers.md#use-a-browser-or-a-second-program). Do not share active SQLite files through file sync software.

## Submit, inspect and review

```sh
field_checkout submit fieldwork/desk --apply - <<'JSON'
{"id":"draft-1","mutation":{"ops":[
  {"op":"create","id":"sign","path":"Sign.md","body":"See [[Ridge]]\n"}
]}}
JSON
field_checkout submit fieldwork/desk --apply - <<'JSON'
{"id":"move-1","mutation":{"ops":[
  {"op":"rename","id":"sign","from":"Sign.md","to":"Map/Entrance.md","update_refs":true}
]}}
JSON
field_checkout view fieldwork/desk
field_checkout receipt fieldwork/desk '{"id":"move-1"}'
field_checkout sync fieldwork/desk '{"log":"fieldwork/log.db"}' --apply
field_checkout sync fieldwork/camp '{"log":"fieldwork/log.db"}' --apply
field_checkout export fieldwork/desk >fieldwork/desk.json
```

- `status` reports unqueued paths in `dirty`. `view` includes visible files, confirmed files, record identities, held decisions, conflicts and the pending count. A query reads the saved view. Run `capture` to include new editor changes. `export` refuses a dirty folder.
- `submit` captures outside edits first. Reuse the same request ID to retry the same operation. Inspect the receipt state. For optimistic concurrency use `if_revision` on a record or `if_version` on the request. A capture can advance that version.
- `sync` captures outside edits and exchanges pages with the log. A rejection can leave the local draft on disk. Compare `held` with `view.confirmed` and the original requests in `view.rejections`. Save a copy of anything to keep. `field_checkout accept fieldwork/desk '{"ids":["draft-1"]}' --apply` installs the logged version **only if** that is the exact set of held request IDs and the disk still matches the reviewed snapshot. The original rejected requests remain available for a new submission.
- An interruption can leave `recovery_required`. `field_checkout recover fieldwork/desk --apply` retries the saved capture or finishes journal recovery. It verifies the owner, transaction and expected bytes. If the observed files match neither side it stops with `ambiguous_checkout`. Preserve the files and metadata before investigating.

## Resolve an offline edit

Run `field_checkout view fieldwork/desk`. If `reviewable` is true, compare each entry in `record_holds`. The entry gives the captured `path`, `mine` and, if available, `theirs`, `theirs_path` and `base`. A removal has `removed: true`. A remote deletion has no `theirs`. The original rejected requests are in `held`.

To keep both copies after reviewing a single collision, substitute the displayed ID and revision into this command. Use a new request ID for the replacement edit.

```sh
field_checkout resolve fieldwork/desk - --apply <<'JSON'
{"id":"answer-1","choices":[{"id":"<hold id>","revision":"<hold revision>","how":"keep_both"}]}
JSON
field_checkout sync fieldwork/desk '{"log":"fieldwork/log.db"}' --apply
```

Supply **one choice per row** in any order. `take_theirs` installs the logged bytes. `keep_mine` uses the saved local bytes at the logged location or retains the reviewed deletion. `use` takes `text` containing the whole new document. `delete` removes the logged record. `keep_both` keeps the logged version and saves the local draft under a conflict name. If there is no logged copy it creates the draft at its own path. Keeping a separate copy of a deletion is invalid.

An unchanged result needs no new log entry. Otherwise a single pending request covers the complete change. The original decisions remain rejected in the history. Check that the new request is confirmed after exchange. A concurrent replacement of the reviewed bytes can put the draft back up for review. If `reviewable` is false, inspect the requests and files directly. For example, a rename that updated backlinks can also have edited notes absent from the request. Preserve any needed files separately before using `accept`.

## Embed it

Use `make library-package` and the [host provider](library.md). Open `mdbase.ReplicaFolder.open(directory,options)` with `collection` and `device` to initialize, an empty object to resume or `{"read_only":true}` to inspect. Release the linear handle with `defer mdbase.close_replica_folder(move folder)`. Call `folder.command(request)` and `folder.sync(mut log,options)` with a separately opened `ReplicaStore`. The same checkout can be opened by [the Node and WebAssembly hosts](replica.md#two-markdown-folders) once closed.

`checkout serve DIRECTORY` accepts a stream of newline-delimited requests. It prints status first. Use `{"action":"view"}`, `{"action":"plan","operations":[{"op":"query"}]}`, `receipt`, `holder`, `checkpoint` or `verify`. With `--apply` the same connection can also run `capture`, `submit`, `accept`, `resolve` and `recover`. A command in the stream cannot open another database.

## Limits and checks

- Keep the original directory and its private `.mdbase/blood-replica` metadata together. Each folder has a single host lease. The metadata includes past and rejected content. The log and exported JSON are plaintext.
- One checkout supports up to 50,000 discovered files, 16 MiB of text and 1,000 operations per capture. Hidden files and unrelated extensions stay local. Keep type and contract definitions stable during exchange. Attachments, nested collections and file paths that obstruct other files are refused. A page that cannot be materialized cannot advance the saved cursor. Earlier valid pages may already be durable.
- These tests cover process interruption and cooperating local writers. No network replication, remote account permissions, encryption, power-loss guarantee or all-files atomic visibility to external readers is provided.
- `make native-checkout-tests` runs the native checkout and cross-client interruption tests. The crash probe is a separate test binary. It sends real `SIGKILL` during initialization, capture, submission, journal publication, installation, rollback, commit and cleanup. Each trial checks read-only inspection before writable recovery, then reopens through another host.
