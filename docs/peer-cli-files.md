# Exchange attachments between folders from the command line

`mdbase-blood peer` keeps Markdown folders in sync through one SQLite log. With `--attachments` a folder also tracks its ordinary files, such as images and PDFs. Their bytes travel in a second SQLite file, named with `--shared-files`. Use trusted local directories on Linux and disposable copies. All changes need `--apply`.

## Try it

Run this from the project directory with existing builds. Use a fresh example directory each time.

```sh
mkdir -p fieldwork/camp fieldwork/desk
printf 'See ![Creek](creek.jpg)\n' >fieldwork/camp/Walk.md
printf 'first picture' >fieldwork/camp/creek.jpg
camp() { node --no-warnings bin/mdbase-blood.mjs -C fieldwork/camp peer "$@"; }
desk() { node --no-warnings bin/mdbase-blood.mjs -C fieldwork/desk peer "$@"; }

camp init creek camp --attachments --apply
camp sync fieldwork/log.sqlite --shared-files fieldwork/files.sqlite --create-only --apply
desk join fieldwork/log.sqlite desk --attachments --shared-files fieldwork/files.sqlite --apply

mv fieldwork/camp/creek.jpg fieldwork/camp/falls.jpg
printf 'See ![Creek](falls.jpg)\n' >fieldwork/camp/Walk.md
camp status
camp sync fieldwork/log.sqlite --shared-files fieldwork/files.sqlite --apply
desk sync fieldwork/log.sqlite --shared-files fieldwork/files.sqlite --apply
diff -r --exclude=.mdbase fieldwork/camp fieldwork/desk
```

Use paths relative to your working directory for the log and shared files. The `-C` option names the checkout. The example updates the Markdown link by hand because an outside move only changes the file path.

## Choose attachments for every device

- `init --attachments` adopts every ordinary file in the folder along with its notes. Check the folder first. Hidden names, symlinks and `node_modules` are skipped.
- `join` needs `--attachments` and `--shared-files` together, and an empty target. It refuses a folder that has other files in it, and leaves them alone. A plain `join` refuses a log that has attachments.
- The choice is fixed when the checkout is created. `sync` then requires `--shared-files` on a checkout with attachments and refuses it on any other. Use the same choice on every device: a plain checkout can't read a page that adds an attachment.

The first `sync --create-only` copies the initial attachments into the shared file before it creates the log, so nobody can join too early. If it's interrupted in between, run the same command again. Otherwise it only accepts a fresh filename. Without `--create-only`, a missing shared file is an error.

Both files must end in `.sqlite`, be separate regular files without links, and sit outside every checkout. The bytes are plaintext. Keep the pair together, and use one pair per collection. To check that the shared file belongs with this log, the command looks for at least one version recorded anywhere in the verified history. This works after a partial repair, even if the shared file has only an earlier upload, a deleted file, or a newer version that the device has never seen. A waiting device uses the same check. It cannot distinguish stores that share a revision or collections that have never logged a file.

## Read the status

For a checkout with attachments, `status` and each writing command add:

| Field | Meaning |
| --- | --- |
| `attachments` | Path, revision and size by file ID |
| `missing` | Attachments whose bytes haven't arrived |
| `missing_files` | Each missing path with its revision and size |
| `dirty` | Changed notes and files that aren't captured yet |

If the log arrives before its bytes, `sync` exits with status 1, `error: "file_missing"` and the missing paths. The folder keeps its previous complete snapshot. Sync again once the shared file has the bytes. Read-only `status` also shows which versions are missing and exits 1 while waiting. A pending capture or interrupted filesystem transaction still needs `peer recover --apply` before inspection.

## Restore lost shared bytes

Keep the verified log. A device can restore the versions it has already confirmed in that history, including earlier versions of replaced and deleted files. A preview leaves all files alone. For the example above, use the following commands if `files.sqlite` has gone missing.

```sh
camp repair fieldwork/log.sqlite --shared-files fieldwork/files.sqlite --create-only
camp repair fieldwork/log.sqlite --shared-files fieldwork/files.sqlite --create-only --apply
desk repair fieldwork/log.sqlite --shared-files fieldwork/files.sqlite
```

If the store still exists, omit `--create-only`. To finish a partial repair, repeat the last command with `--apply` from another device that has kept the older versions. Then run `sync` on any waiting devices.

The report names the log `head` and the device's `device_head`. `required` counts unique versions across the entire log. `present` counts the ones already verified in the store. `recoverable` and `unavailable` list the other revisions and sizes before copying. `restored` counts the bytes and versions actually copied. A preview succeeds even with gaps. An incomplete apply commits what the device can supply, reports `complete:false` and exits 1. Check the report before taking a [backup](native-checkouts.md).

The source folder and log remain read-only. The command never scans a working file for a match, queues an edit, publishes a draft or overwrites a damaged row. If a required row has the wrong hash or length, repair stops before committing any insert. An unrelated nonempty store, a divergent log, a log older than the device, aliases and private stores are refused. If a process dies while creating a store, check the final name before retrying. Private `.blood-database-*.tmp` files and their SQLite sidecars may remain next to it. A successful publication is a single no-replace rename. Treat incomplete staging files as private data.

After a crash with a large repair in flight, SQLite may need its rollback journal to undo an unfinished transaction. A read-only preview can then fail. Leave the journal in place. Retry the original repair with `--apply` on the same store, without `--create-only` if the final name already exists. A writable open lets SQLite recover before Blood checks the rows again.

## Review held edits

Most overlapping note edits merge, and any overlap is listed under `conflicts`. Two devices replacing the same attachment can't merge, so the second edit is refused along with any notes captured with it. A refused edit stays in the folder. The command exits with status 1 and lists `record_holds` for notes and `file_holds` for attachments. Each row has an `id`, the `revision` of the review, and the two versions as `mine` and `theirs`. If `theirs` is absent, check `reason`. The value `deleted_elsewhere` means the logged version was deleted. The value `not_logged` means a new local item never made it into the log. Choosing `take_theirs` in either case removes the local item from the folder.

Notes include their text. To look at an attachment, save a version to a new file outside the checkout. This also works for a version that lost, on the device that made it:

```sh
desk attachment sha256:HASH fieldwork/theirs.jpg --apply
```

Then answer every hold in one JSON array, from a file or stdin (`-`):

```sh
desk resolve - --apply <<'JSON'
[
  {"id":"NOTE_HOLD","revision":"NOTE_REVISION","how":"use","text":"Both sentences.\n"},
  {"id":"FILE_HOLD","revision":"FILE_REVISION","how":"keep_both"}
]
JSON
```

| `how` | Result |
| --- | --- |
| `keep_mine` | Replace the logged version, or repeat your deletion |
| `take_theirs` | Accept the logged version |
| `keep_both` | Keep the logged version and add yours, under a new name if needed |
| `delete` | Delete it for everyone |
| `use` | Save the given `text`. Notes only |

`resolve` changes nothing if a hold is unanswered, if the other version has changed since the review (`hold_changed`), or if the folder has newer edits (`dirty_checkout`). It also works for note holds in a checkout without attachments. `reviewable: false` means that some edits can't be answered this way. `peer accept ID...` still takes the logged version of everything. Sync afterwards to share the result.

You can repeat the same `resolve` command after a lost reply. The CLI derives its request ID from the reviewed choices, so their order does not matter. A saved answer returns `replayed: true`, `written: []` and the current receipt if there was an edit. It leaves later drafts alone. Check `held` and the receipt again before treating the replacement as confirmed.

## Limits

- `peer export` and `peer log` write metadata and note text, without attachment bytes. `peer import` doesn't accept archives with attachments.
- A folder can have 64 MiB of attachments in up to 16,384 files. The shared file only grows. Old versions are never removed.
- A late joiner may only have the current versions. If no device has an old version, repair cannot recreate it. Keep an independent backup of the log and file store together.
- Add or replace attachments by changing the files, then `capture` or `sync`. `peer edit` accepts `file_move` and `file_delete` with an ID from `attachments`. Use `file_put` only for bytes already held locally.

Run the tests with `node --no-warnings --test test/peer-cli-files.test.mjs`. They start the real command for each step, with one folder on the native engine and the other on WebAssembly.
