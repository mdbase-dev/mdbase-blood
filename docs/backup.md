# Portable backups

To edit an exported collection in a plain directory, restore its log and byte store, then [join it as an attachment checkout](native-checkouts.md#bring-photos-and-other-files). A subsequent log backup can bring those edits back to the original Editor library after review.

A `.blood` file contains a verified local log and all the unique plaintext attachment bytes its history needs. It includes old files, deleted notes, prior versions and conflict material. Keep it private. Its checks detect corruption and inconsistent replay. They cannot establish who made a change. Use trusted archives and keep the original collection while testing.

The [local Editor](offline-editor.md) has three downloads. Pick **Download full backup** to move to a different browser or the Blood command line. Pick **Download Markdown folder** to open the current files in another editor. Pick **Download Blood log** for just the JSON history. A JSON log can point to attachment bytes stored elsewhere.

## Read and change a backup

Build with `make native`. Set `MDB` to the absolute path of `build/mdbase` before changing directories. The backup commands write to standard output and leave their inputs alone. Always choose a fresh output path. A shell opens a redirected file before the command starts and can truncate the original.

```sh
MDB=$PWD/build/mdbase
"$MDB" backup inspect "Field notes.blood"
"$MDB" backup zip "Field notes.blood" > notes.zip
"$MDB" backup log "Field notes.blood" > field.json
```

`inspect` reports the log head, current paths, stable record IDs, revisions and the list of stored attachment hashes and sizes. `zip` emits an ordinary uncompressed ZIP containing the current Markdown, settings, schemas and live attachments. It excludes deleted files. `log` emits the original JSON exactly. `backup object FILE sha256:…` emits the raw bytes of one revision, including an earlier upload.

To try a complete round trip with the sample task collection, run these commands from the repository root.

```sh
set -eC
MDB=$PWD/build/mdbase
"$MDB" backup from-folder survey examples/tasks > survey.blood
printf '%s\n' '{"op":"update","id":"Tasks/Print maps.md","patch":{"title":"Print contour maps"}}' |
  "$MDB" backup edit survey.blood print-maps - > revised.blood
"$MDB" backup inspect revised.blood
"$MDB" backup zip revised.blood > revised.zip
```

`from-folder` reads a trusted, idle directory twice to check names and file stamps. It includes declared record extensions, type definitions, JSON, Bases and YAML text, large Markdown and ordinary attachments. It skips dotfiles, dependency directories and nested collections. Remove any other private files first. A visible symlink, malformed UTF-8 text, colliding name or interrupted journal stops the import. Choose an output path outside the source folder. The limits are 50,000 files and 64 MiB combined. Oversized Markdown is kept as an unindexed file.

New records created through Editor generally have UUIDs. For imported files, the initial IDs can be paths. Copy the ID and revision from `inspect`. Set `if_revision` on the operation to reject a stale edit. `edit` takes one operation, an array of operations or a mutation containing `ops`, just like [exchange edit](exchange.md). The mutation ID must be new. A failed operation, unconfirmed edit or missing file object produces no backup on stdout. Use **Apply updates** on the original collection to review the resulting extension or **Open log or backup** for a separate copy.

## Restore a full backup into a native log

Run `make native-library`. The standalone program can install a full Editor
download in two fresh SQLite files. Later downloads can extend the same log.
Start in a private directory. Keep the original download.

```sh
field_peer() { build/mdbase-local peer "$@"; }
field_peer restore field/log.db '{"files":"field/files.db"}' < creek.blood > preview.json
cat preview.json
```

Review `changes` and the two heads in `review`. `from` is null for a new log.
`added` counts new history entries, so a new log with only initial files can
have zero added entries. `attachments` and `bytes` count unique objects across
the **whole history**. Preview creates neither database. To apply that exact
review with jq installed, run

```sh
options=$(jq -ce 'select(.valid) | {files:"field/files.db",review}' preview.json) &&
  field_peer restore field/log.db "$options" --apply < creek.blood
```

The target must be new or a verified prefix of the download. A different
collection, a fork, a shorter history or a device database is refused.
Supplying `review` also rejects a different download or a changed prefix.
An exact retry at the target head can repair missing objects without
appending entries. Omitting `review` with `--apply` still checks the prefix
but permits any current prefix of the download. A separate `files` database
is required for applying a backup containing attachments.

Use [join and sync](native-peers.md#share-attachment-bytes) to edit from
another device. After syncing, export the log to a **new** file. The shell
truncates redirected output before starting the command.

```sh
field_peer backup field/log.db '{"files":"field/files.db"}' > later.blood
```

Open `later.blood` as a copy or review the update in the original Editor.
An export includes confirmed log history. Pending edits on other devices
must reach the log first. Missing historical bytes fail the export before
any backup data reaches stdout. Diagnostics go to stderr.

Restore verifies the complete input before writing, stores immutable bytes,
then publishes the log under SQLite's write lock. If a process dies or a
concurrent writer wins, some verified bytes can remain unreferenced.
Retry the same review after a lost reply. After `review_changed`,
`concurrent_modification` or `store_exists`, preview again and check the
new contents. For a fork, restore to another location.

In a Blood application, use `log.backup(options)` and
`mdbase.restore_log(path,options,move data,apply)`. Run `make native-peer-tests`
for interrupted restores and writer races, and `make editor-backup` for an
Editor to native to Editor round trip using the SDK and IndexedDB test driver.

## Carry attachment bytes through an exchange

For live peers, [sharedFiles](sdk.md#exchange-bytes-between-independent-devices) can copy current attachment bytes into each device on sync. Seed its shared store with `backup.restoreFiles(sharedFiles)` when starting from an existing backup. A receiver that has only current revisions may be missing files required for a full historical backup. Keep the shared store with the log.

`backup pack LOG [BLOBS]` replays a log and looks up its required objects in `BLOBS`. Each filename consists of the 64 lowercase hexadecimal digits of the SHA-256 revision. The command reads regular files only and verifies every length and digest. The directory can contain other objects. Only content descriptors admitted by Blood can select a file. Paths and frontmatter inside user documents never select host files.

`backup advance ORIGINAL LOG [BLOBS]` verifies that the new log extends the exact original head, then reuses every available object in the original backup. Supply `BLOBS` only when the new log introduces additional bytes. Older or divergent logs are refused. The corresponding Node and Wasm module works with in-memory, SQLite and IndexedDB stores.

```js
import {packBackup, openBackup, zipBackup} from 'mdbase-blood/backup';

const data = await packBackup(engine, log, files);
const backup = await openBackup(otherEngine, data);
const zip = await zipBackup(wasmModule, data);
await backup.restoreFiles(destinationFiles);
await destinationLog.extend(backup.archive);
```

The destination log must already share the genesis. For a new destination, open a log from `backup.archive`. The bytes are append-only and arrive before references become visible. A failed publication can leave unreferenced objects. In the browser `extend(archive, {ifVersion})` verifies the whole extension and replaces the journal with one fresh checkpoint in a single IndexedDB transaction, even across several 64-entry pages. A stale application must refresh and review again.

`zipBackup` calls the same Blood routine as `backup zip`. ZIP entries are sorted by path and carry a fixed date, so matching current folders produce identical exports even if their histories differ. The raw `mdbase_backup_zip` ABI accepts a backup byte slice and an output byte slice. It returns zero on refusal or the required byte count on success. If the output is short, the caller can retry without a partial write. The native and Wasm tests include this case.

## Format and limits

The byte sequence starts with the ASCII line `mdbase-blood/backup/1\n`, followed by a four-byte unsigned little-endian length, the UTF-8 JSON log, the concatenated raw objects in ascending revision order, and a 32-byte SHA-256 digest over all preceding bytes. Each unique revision appears once, including zero-length content. Blood derives lengths from the initial objects, tombstones and all accepted file operations during replay. An inconsistent size, damaged log, mismatched file or trailing data prevents opening the backup.

Current bounds are 64 MiB for JSON, 64 MiB for the combined unique file bytes and 16,384 unique revisions. ZIP output is bounded to 128 MiB and rejects unsafe names and directory collisions. Only plaintext blob descriptors are supported. Use the [local peer protocol](replica.md) separately for devices with pending edits.

[The tests](../test/backup.test.mjs) cross the native and Wasm engines, verify earlier versions after delete, tamper with each layer and validate the native ZIP with Python's independent reader. [The browser journal tests](../test/browser-replica.test.mjs) cover a 66-entry import, a quota failure and stale concurrent writers.
