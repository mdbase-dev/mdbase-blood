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

## Bring photos and other files

Opt in when creating **each** folder. This includes ordinary visible files such as PDFs and photos, even if no note links to them. Check the contents of a dedicated copy first. The default still tracks only selected text. Existing checkouts retain their original mode. Use a new folder for a different mode.

The following example starts a new collection. Keep both databases outside both folders, and in the same working directory for these commands.

```sh
mkdir -p survey/camp
printf '![Bridge](bridge.png)\n' >survey/camp/Walk.md
printf '\211PNG\r\n\032\n\000\377' >survey/camp/bridge.png
survey_checkout() { build/mdbase-local checkout "$@"; }
survey_checkout init survey/camp '{"collection":"walk","device":"camp","attachments":true}' --apply
survey_checkout sync survey/camp '{"log":"survey/log.db","shared_files":"survey/bytes.db","create":true}' --apply
survey_checkout join survey/desk '{"device":"desk","log":"survey/log.db","shared_files":"survey/bytes.db","attachments":true}' --apply

printf 'One more note\n' >>survey/desk/Walk.md
printf '\000\001' >>survey/desk/bridge.png
survey_checkout capture survey/desk --apply
survey_checkout sync survey/desk '{"log":"survey/log.db","shared_files":"survey/bytes.db"}' --apply
survey_checkout sync survey/camp '{"log":"survey/log.db","shared_files":"survey/bytes.db"}' --apply
cmp survey/camp/Walk.md survey/desk/Walk.md
cmp survey/camp/bridge.png survey/desk/bridge.png
build/mdbase-local peer backup survey/log.db '{"files":"survey/bytes.db"}' >survey/full.blood
```

Here `bridge.png` contains a few test bytes. The first device copies its initial bytes to `shared_files` **before** creating the log. Every join and sync uses that shared byte store. The private copy lives in `.mdbase/blood-replica/files.sqlite`. A `file_missing` error can leave the history ahead of the visible folder. Supply the missing bytes and repeat `sync`, even at an unchanged head. The old snapshot stays on disk until every file needed for the new one is available. Read-only `view` reports `missing` paths and `missing_files` with the required revision and size, even while waiting. A pending journal or unfinished capture still needs `recover --apply`.

Use `repair` to check or refill an existing shared file store from a device's private copies. The source checkout and log stay read-only. When the entire file store is lost, include `"create":true` in both commands. Creating a store requires the name and its SQLite sidecar names to be free.

```sh
survey_checkout repair survey/camp '{"log":"survey/log.db","shared_files":"survey/bytes.db"}'
survey_checkout repair survey/camp '{"log":"survey/log.db","shared_files":"survey/bytes.db"}' --apply
```

Keep the log and shared bytes outside every managed checkout. The host refuses a nonempty shared store with no version in common with the log once the log has recorded a file. An old version is enough to recognize a partial repair. A missing or empty store can still leave a standalone checkout waiting for bytes. The Node CLI requires an existing store with a matching version when the log has attachments. Neither check establishes ownership. Use a separate store per collection.

The [report and retry rules](peer-cli-files.md#restore-lost-shared-bytes) match the Node command. Completion covers every logged version through the reported head. The check can run again on a later head. An incomplete apply exits 1 and keeps the verified rows, allowing a second device to contribute the rest.

A capture can include a note and a photo in the same request. When moving and editing a photo, capture the move first, then edit and capture again. Blood refuses `attachment_move_with_edit` when it identifies both changes to one file in a scan. Without identity evidence a move and replacement can look like a deletion and a new file. Outside moves leave note links alone. For embedded images prefer `![Bridge](bridge.png)` or `![[./bridge.png]]`. A bare `![[bridge.png]]` is treated as a record name for link resolution, even when a viewer displays the image. Use `submit` with `file_move` and `update_refs:true` for a planned move with reference updates. A direct `file_put` may only reuse a version already stored locally. For new contents, save a file and run `capture`.

`view` returns `file_holds` alongside `record_holds` on a reviewable rejection. Each file row identifies the local and remote versions by digest and length when present. Send the current `id` and `revision` for every row together to `resolve`. The file options are `keep_mine`, `take_theirs`, `delete` and `keep_both`. The last requires a local copy. Only notes accept `use` with replacement text. Review both the file and the note after keeping two copies, since a note can still refer to the original name.

If the log advances while you edit the previous photo, the next capture may find that its base revision is already stale. The whole refused batch stays on disk for review, including notes saved alongside the photo. A row with no `theirs` can mean `deleted_elsewhere` or `not_logged`. The second describes a new item that was never published. In both cases `take_theirs` removes the local item.

A file may become a directory of tracked items, or the reverse, in a single scan. The other checkout applies the change through the [directory journal](recovery.md#files-replacing-directories). Move unrelated contents out of the way first. A file moving onto a vacated name retains its local mode. Permissions are local to each device.

The [full backup](backup.md) includes logged versions of attachments and can be opened in the [offline Editor](offline-editor.md). A checkout JSON export does **not** include the bytes. A log backup does not include drafts that are only in a device queue or local rejected copies. Keep those folders and their private stores until the work is confirmed.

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
- A new `submit` captures outside edits first. Use `if_revision` on a record or `if_version` on the request. A capture can advance that version. Retrying an ordinary submission with the same ID returns the original decision in its current state, even if a rejection is waiting for review or the version has advanced. It ignores replacement operations and leaves newer outside edits for a separate capture. Use a fresh ID for a corrected submission. An ID belonging to another device gives `mutation_collision`.
- If SQLite saved a change but the process died before installing it, the editor can still change the old file. The next capture merges disjoint edits. An overlap leaves the editor's file in place and puts the whole capture up for review against the already saved change. A later conflict at the shared log still follows the ordinary merge policy.
- `sync` captures outside edits and exchanges pages with the log. A rejection can leave the local draft on disk. Compare `held` with `view.confirmed` and the original requests in `view.rejections`. Save a copy of anything to keep. `field_checkout accept fieldwork/desk '{"ids":["draft-1"]}' --apply` installs the logged version **only if** that is the exact set of held request IDs and the disk still matches the reviewed snapshot. The original rejected requests remain available for a new submission.
- An interruption can leave `recovery_required`. `field_checkout recover fieldwork/desk --apply` retries the saved capture or finishes journal recovery. It verifies the owner, transaction and expected bytes. If the observed files match neither side it stops with `ambiguous_checkout`. Preserve the files and metadata before investigating.

## Resolve an offline edit

Run `field_checkout view fieldwork/desk`. If `reviewable` is true, compare each entry in `record_holds`. The entry gives the captured `path`, `mine` and, if available, `theirs`, `theirs_path` and `base`. A removal has `removed: true`. A remote deletion has no `theirs`. The original rejected requests are in `held`.

To keep both copies after reviewing a single collision, substitute the displayed ID and revision into this command. Use a new request ID for the decision, even if it needs no replacement edit.

```sh
field_checkout resolve fieldwork/desk - --apply <<'JSON'
{"id":"answer-1","choices":[{"id":"<hold id>","revision":"<hold revision>","how":"keep_both"}]}
JSON
field_checkout sync fieldwork/desk '{"log":"fieldwork/log.db"}' --apply
```

Supply **one choice per row** in any order. `take_theirs` installs the logged bytes. `keep_mine` uses the saved local bytes at the logged location or retains the reviewed deletion. `use` takes `text` containing the whole new document. `delete` removes the logged record. `keep_both` keeps the logged version and saves the local draft under a conflict name. If there is no logged copy it creates the draft at its own path. Keeping a separate copy of a deletion is invalid.

If you lose the response, repeat the **same request ID and choices**. Changing the order of the rows is safe. On a retry, `replayed: true` and `written: []` mean this decision was already saved. An edit returns its current receipt, which can now be confirmed or rejected. An answer like `take_theirs` can finish without an edit or a receipt. A different answer or a new submit using that ID fails with `mutation_reused`. A failed review leaves the ID free. The separate `accept` command has no request ID and still requires a live set of holds.

The checkout keeps the ID and a digest of the answer in its checksummed marker. It saves them in the same step as releasing the drafts. These bindings stay with this folder. They survive changing hosts and do not travel in the shared log. A checkout from an older build remains readable. It has no bindings for reviews it already finished. Finish any interrupted decisions with the new build on either host to retain retry support for decisions started with this version.

An unchanged result needs no new log entry. Otherwise a single pending request covers the complete change. The original decisions remain rejected in the history. Check that the new request is confirmed after exchange. A concurrent replacement of the reviewed bytes can put the draft back up for review. If `reviewable` is false, inspect the requests and files directly. For example, a rename that updated backlinks can also have edited notes absent from the request. Preserve any needed files separately before using `accept`.

## Embed it

Use `make library-package` and the [host provider](library.md). Open `mdbase.ReplicaFolder.open(directory,options)` with `collection` and `device` to initialize, an empty object to resume or `{"read_only":true}` to inspect. Release the linear handle with `defer mdbase.close_replica_folder(move folder)`. Call `folder.command(request)` and `folder.sync(mut log,options)` with a separately opened `ReplicaStore`. To create a new log from a folder, call `folder.sync_log(options)` with the CLI sync fields including `create:true`. This copies any initial attachments before publishing the log. The same checkout can be opened by [the Node and WebAssembly hosts](replica.md#two-markdown-folders) once closed.

`checkout serve DIRECTORY` accepts a stream of newline-delimited requests. It prints status first. Use `{"action":"view"}`, `{"action":"plan","operations":[{"op":"query"}]}`, `receipt`, `holder`, `checkpoint` or `verify`. With `--apply` the same connection can also run `capture`, `submit`, `accept`, `resolve` and `recover`. A command in the stream cannot open another database.

## Limits and checks

- Keep the original directory and its private `.mdbase/blood-replica` metadata together. Each folder has a single host lease. The metadata includes past and rejected content. The log and exported JSON are plaintext.
- One checkout supports up to 50,000 discovered files, 16 MiB of text and 1,000 operations per capture. Hidden files and unrelated extensions stay local. Keep type and contract definitions stable during exchange. Attachment mode also allows up to 16,384 attachments and 64 MiB of current attachment content within the 50,000 files. The ordinary-file walk visits at most 200,000 entries. Nested collections, linked attachments, role changes and file paths that obstruct other files are refused. A page that cannot be materialized cannot advance the saved cursor. Earlier valid pages may already be durable.
- These tests cover process interruption and cooperating local writers. No network replication, remote account permissions, encryption, power-loss guarantee or all-files atomic visibility to external readers is provided.
- `make native-checkout-tests` runs the native checkout and cross-client interruption tests. The crash probe is a separate test binary. It sends real `SIGKILL` during initialization, capture, submission, journal publication, installation, rollback, commit and cleanup. Each trial checks read-only inspection before writable recovery, then reopens through another host.
