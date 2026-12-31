# Recover a local edit

**For edits made through a hosted library or SDK connection, reopen that folder with its original state database.** See [hosted saves](#hosted-folder-save-checks) and [version 4](#sqlite-decisions-for-single-edits). The commands below handle file journals without a SQLite decision.

The native executable and Node CLI share two standalone journal versions. Ordinary file transactions use version 2. A replica checkout uses version 3 when a file and a directory exchange names or one replaces the other. Either can inspect and recover a transaction begun by the other on the same machine. If a writer stops during a commit, each directory host refuses to open the collection while `.mdbase-blood-txn` is present. Leave the journal in place. Stop other editors of the same directory and make a copy, including hidden files, before attempting recovery on valuable data.

```sh
build/mdbase -C /path/to/collection recover
build/mdbase -C /path/to/collection recover --apply
build/mdbase -C /path/to/collection validate
```

Substitute `bin/mdbase-blood.mjs` for `build/mdbase` to use Node. The first command inspects only. A `clean` result means there is no active journal. For `interrupted`, the command lists the paths where it would remove a new file, restore a backup, replace an installed file with its backup, or leave the path untouched. For `committed` the installed state stays in place and the remaining work is cleanup. The second command checks the journal again and performs the indicated action. The Node equivalent is `recoverDirectory(engine, directory, {apply:true})`. Omitting the third argument gives a preview.

Use the same local host that started the write. Unknown owners, live process IDs, a different host, missing evidence, external edits and unexpected journal files can block recovery. In that case keep the journal and the currently visible files. The manifest associates a path with a numbered `.old` backup and a `.new` replacement when present. A numbered file can still be hardlinked to a live file. Copy it to a separate recovery location before inspecting or modifying it. Never edit the journal's files in place.

## Folder hosts

For a folder with an existing `.mdbase` directory, the standalone and Node writers also acquire Connect's `.mdbase/host.lock` on commit and recovery. They leave `host.json` alone. A live OS owner, a different announced host such as Obsidian, or an unreadable descriptor blocks writes. Queries and previews can still run. Close the current host before applying the edit. A dead library descriptor is harmless if the OS lock is free.

Folders without `.mdbase` keep using the journal alone. If the directory appears before installation or before the marker, the writer stops and rolls back. Avoid starting another host concurrently when first initializing a folder. The Node writer needs the native helper from `make native` to take a host lock, even when the query engine is WebAssembly.

## Protocol

1. Write the replacements and a versioned manifest to a private directory on the same filesystem. Flush the new files and directory, then publish the directory by rename. A second writer cannot replace this nonempty directory.
2. Rescan the collection and compare the original source bytes with the snapshot used for planning. Move original files to numbered backups and install replacements using exclusive hard links. Flush the affected directories.
3. Link the manifest to `committed`. The marker separates rollback from preserving the new state. Release links to live files before retiring the directory by rename. Remove the private retired directory.
4. On recovery, check the names, file types, sizes, SHA-256 digests, hard link identities and owner evidence. Preview all paths before changing any. Create a unique pending owner file, verify that the manifest still matches the inspected journal, then hard-link the pending file into an exclusive recovery slot and recheck the journal. This ordering prevents delayed recovery from claiming a newer writer's transaction. If a recovering process dies, another process can repeat the inspection and claim the next slot.

For an ordinary batch, each backup reaches the journal directory before the writer links a replacement. The writer flushes all changes to a given destination directory together before making the commit marker. Creating parents, installing a migration backup and exchanging directories retain their own ordering barriers. This relies on [directory synchronization](https://man7.org/linux/man-pages/man2/fsync.2.html) as well as flushing each new file.

For an unhosted update this reduced the file and directory flush count from 10 to 9 on both writers. A batch of 12 replacements in one directory went from 54 to 31. The same mixed six-file batch in three directories went from 26 to 19. These counts exclude SQLite, which has its own synchronization calls on hosted saves.

On Linux, `make journal-flush` intercepts the real `fsync` and `fdatasync` calls of each writer. It counts the calls for a single update, twelve updates in one folder and a batch with edits, a new note and a deletion in three folders. On the mixed batch it then returns an I/O error instead of each call or kills the process immediately after it. The other host must recover the complete old or complete new set according to the commit marker. These are process and syscall tests. They cannot establish how a storage device behaves on power loss.

A crash before publication or after retirement can leave private directories named `.mdbase-blood-preparing-*` or `.mdbase-blood-retired-*`. They may contain private copies of files. They are ignored by discovery and are outside the active journal. Empty new folders may survive an interrupted edit.

This protocol assumes a local POSIX filesystem with reliable rename, hard links and directory sync. Tests exercise actual process kills during commits and recovery on Linux. They do not simulate controller failures or physical power loss. The lock coordinates cooperating hosts only. Other programs can observe a partially applied transaction or race filesystem calls. Mode bits are preserved on replaced files. Ownership, ACLs and extended attributes can change. Avoid writing to shared network volumes or directories controlled by untrusted users.

## Files replacing directories

For example, one peer may remove `data/raw.bin` and create a file called `data` while another peer is offline. Both changes belong to the same checkout transaction. Its version 3 manifest adds `directories` to the ordinary file entries. Each row gives the relative `name`, whether the directory belongs to the `original` snapshot and its local device and inode in `identity`. The read-only recovery preview reports those rows too. Older readers reject this manifest. Use an updated reader on the same filesystem.

The host first moves deleted files into the journal. It moves emptied directories into numbered `.dir` slots, deepest first, then puts new directories in place, parents first. Finally it installs files. Rollback runs in reverse order. An emptied directory keeps its inode and permissions if restored. A tracked file moving onto an occupied name keeps its own mode even when the two contents match. New file identities start private.

The host only replaces empty directories or those containing exactly the tracked children being removed. An unrelated child, including a hidden file, blocks the change. Preserve any outside edits before retrying. A program can still save into a moved directory through an open handle. Cleanup uses `rmdir` on each slot so such a save leaves the journal in place for investigation.

`make native-checkout-tests` runs [layout changes](../test/mixed-folder-races.mjs) and [interruption tests](../test/mixed-layout-interrupt.mjs). The tests interrupt each directory move, interrupt recovery itself and hand the same checkout to the other host. They also check outside writes during recovery and a replaced directory with the right name and mode but a different inode.

## Process exit checks

Run `make journal-model` on a local filesystem. For a disposable test location, set `MDBASE_TEST_DIR` to a private directory on that filesystem.

The [state explorer](../scripts/journal-model.mjs) executes the Node commit, inspect, repair and retirement functions. It snapshots files, modes and hard link relationships after changes to data, names and permissions. At each captured active state it reconstructs the files, treats the previous owners as dead, previews recovery, applies recovery and checks that a second recovery is a no-op. Each active state is also reconstructed for the standalone Blood executable. This copy uses the PID of an exited child instead of the live test runner. A new state reached within Node recovery is added to the same queue. A separate [test suite](../test/journal.test.mjs) kills actual processes, checks stale recovery claims and tests live ownership and external edits.

Run `make journal-interrupt` to test both directions. A [test-only Blood layer](../test/journal_probe.blood) forwards real filesystem operations and can terminate its own process after a selected call, return an I/O error before one, or pause while another process acts. The [cross-host tests](../test/journal-native.mjs) cover ten stops during writing and seven during recovery for each direction, plus 17 injected I/O failures. They also check a delayed recovery encountering a replacement journal and a configuration edit between planning and installation.

The [migration checks](../test/journal-native.mjs) add 11 interruptions during an upgrade and ten during restore in each direction. Each of the 42 stops is recovered by the other host. Two additional cases pause installation just before verification, edit an unrelated note externally, and check that rollback retains that edit.

The expected result comes from the initial files, the specified edits and whether the commit marker was linked. Every state with the lock released must expose all old files or all new files as appropriate. The check includes permissions, an unrelated record and the absence of hard links to live files. Empty directories and hidden retired or preparing files can remain.

The version 2 model covers one create, save or delete and the six possible installation orders of all three. It treats exited recovery claims of length two or more as one class and retains the set of pending file stages, ignoring random names and multiplicities. On Linux the nine scenarios produced 1,940 active states, comprising 1,480 pre-commit states and 460 committed states. The explorer reached all five recovery actions. Counts can vary with the way Node implements recursive removal.

The second run (`node scripts/journal-model.mjs --layout`) exercises nested expansion and collapse, both at once, and an empty destination directory. The combined case also moves a file onto an identically named destination with different permissions and identical bytes. On Linux with Node 22 this produced 1,332 active states (992 before commit and 340 after) and 26,264 interruption points during recovery. Both readers agreed on all directory previews and restored the expected directory identities, file modes and bytes. There were 45 additional refusals for outside writes and directory substitutions. These counts use a Node writer on tmpfs. Restoring a model state remaps its directory inode numbers on the test filesystem. Separate process tests exercise both writers without that remapping.

This is bounded evidence for process interruption. It assumes completed filesystem calls and no other editors. It does not simulate torn writes, reordered persistent storage, disk failures, device power loss or all possible interleavings of live processes.

## Choosing the SQLite journal

The state database and the Markdown transaction have separate journals. `stateJournal` selects SQLite's persistent mode for `blood-v1.sqlite` only. The file checks, backup links and recovery decisions are the same in both modes. The host uses `synchronous=FULL` by default. Omitting the option keeps the stored mode. A new state file uses SQLite's default rollback journal on the tested builds.

For a durable store used on one computer with a local filesystem, you can try `stateJournal: 'wal'`. [SQLite WAL](https://sqlite.org/wal.html) can reduce [time waiting on the drive](folder-performance.md#waiting-for-durable-writes). It needs same-machine access to the database and can leave live `-wal` and `-shm` files. Keep the entire state directory private. Use the backup API or close all handles cleanly before copying the directory. Never discard a WAL file to force a reopen. Use a maintained SQLite version, particularly if other tools can open a live store. Use `'delete'` to return to rollback journaling. Changing modes can require exclusive database access.

- In `mdbase-blood/local`, pass `{stateJournal: 'wal'}` to `Collection.open`. In `mdbase-blood/stdio` pass `{apply: true, stateJournal: 'wal'}`.
- For `mdbase-local serve` or `mdbase-data serve --stdio` add `--apply --state-journal wal`. A viewer cannot change the mode.
- Blood and C options use `"state_journal": "wal"`. Python accepts `open_folder(root, state_journal="wal")`. For Rust use `.state_journal(mdbase::StateJournal::Wal)` or `StateJournal::Delete` on the collection builder.

The host verifies the identity database and recovers unfinished work before switching modes. The [mode tests](../test/local-journal-mode.test.mjs) verify record identity, protection from outside edits and exclusive writer access. The [interruption tests](../test/local-interrupt.mjs) repeat event-policy saves with both journal modes. The [SDK tests](../test/sdk/stdio.mjs) kill a multi-file rename and deletion at 15 boundaries for each combination of two journal modes and two recovery hosts. These are process exits. They do not simulate storage hardware losing acknowledged writes.

## SQLite decisions for single edits

Use `commitMode: 'sqlite'` for an experimental way to commit a single edit. The default is `'journal'` on every open. A new handle can switch back without migrating data. All modes keep the selected [outside-edit checks](#hosted-folder-save-checks). This option alone does not enable event monitoring or narrow which files the host checks.

- In `mdbase-blood/local` pass `{commitMode: 'sqlite'}` to `Collection.open`. In `mdbase-blood/stdio` use `{apply: true, commitMode: 'sqlite'}`. Either CLI server accepts `--apply --commit-mode sqlite`.
- For Blood and C set `"commit_mode": "sqlite"`. Python accepts `open_folder(root, commit_mode="sqlite")`. The Rust builder accepts `.commit_mode(mdbase::CommitMode::Sqlite)`.
- Only one `update` or `replace` of a known note at its current path can use this path. It must actually change the contents, and the folder must have no holds, missing records or rejected input. Batches, file uploads, moves, creation, deletion and conflict resolution keep the ordinary protocol.

For an eligible save the host prepares the replacement file, writes a version 4 manifest and publishes the directory journal. A checksum binds the prior SQLite decision, database device and inode, writer, host lock, path and file fingerprints. The host rechecks the folder, backs up the old file and installs the new one. It verifies the links and bytes before changing SQLite.

One SQL transaction changes the record, accepted bytes, file identity, SDK receipt and decision token together. The new token covers the exact manifest bytes and database identity. There is no `pending` row or separate `committed` link. SQLite uses [`synchronous=EXTRA`](https://www.sqlite.org/pragma.html#pragma_synchronous) while this option is active. In DELETE mode this adds a directory sync after SQLite removes its own journal. The WAL guarantees are the same as FULL.

**After a lost reply or interrupted save, close the handle and reopen the same folder with its original state directory.** Either current host can do this without the flag. Older hosts and the unhosted `recover` command cannot decide a version 4 journal. Keep the entire folder and private state together. Replacing the database with a copy, restoring it in place or removing a WAL file can prevent recovery or make it choose the wrong contents. A prior database restored over the same inode is outside the protocol.

Recovery reacquires the host lock. If the lock identity changed it also requires the former owner to be dead. It verifies the manifest, backup and replacement. A committed token keeps the installed note. A matching prior token authorises rollback. Recovery durably records the outcome before touching either file, including when a previous attempt stopped in SQLite. For rollback the new token also prevents a delayed original writer from committing. Unknown evidence or conflicting bytes stop automatic cleanup. Copy all versions elsewhere before manual repair, including the numbered files inside the journal.

For an uncertain SDK outcome retry the exact same request with its original mutation ID. The caller can also inspect the durable receipt. A local call without an ID must check the recovered record before trying again.

[The protocol model](publication-model.md) exercises interrupted calls, including simulated power loss. [The process tests](../test/local-publication.mjs) use both host directions, and [the Linux traces](../test/publication-order.mjs) check the order of real syncs. These checks cannot establish how a particular drive handles power failure.

## Hosted folder save checks

By default the [standalone Blood host](library.md) and [Node library](local.md) share a journal and a pending row in their own SQLite database. Reopen with either host to reconcile both stores together. The unhosted CLI cannot finish the SQLite part. The standalone host compares the live input bytes directly during a full check. The following helper behavior applies to the Node host.

`Collection.open(root)` in `mdbase-blood/local` defaults to `writeCheck: 'folder'`. It checks the complete observed set just after publishing the journal. On Linux an eligible folder (128–50,000 observed files and at most 64 MiB of text) can keep a read-only [Blood helper](folder-performance.md#what-a-save-protects) that compares names and exact bytes on each check. The host only advances its expected contents after committed changes. Without the resident helper a fresh scan can compare a SHA-256 digest of sorted paths and exact bytes, each with a length prefix. A mismatch or helper error triggers the per-file diagnostic check. Changes to unrelated dependencies can block a save. Any optimistic comparison still has a race with another editor after the check. Use cooperative local tools and backups.

Linux hosts can opt into `writeCheck: 'events'`. Use `--write-check events` with `mdbase-local serve` or [`mdbase-data serve --stdio --apply`](stdio.md), `check_with_events()` on a Rust builder, or `write_check="events"` in Python. This setting is for trusted, local collections where editors use ordinary filesystem operations.

- Before the first observation the [Blood reader](../src/write_events.blood) subscribes to the visible directory tree, including empty directories. The Node hosts use a native helper for both Wasm and native engines.
- Only in-place updates and replacements qualify. During verification the host reads edited files, known resources and every other visible file named by the queue. It requires both halves of the rename publishing **this** journal, with a matching cookie on the root watch. A quiet queue cannot authorize a save.
- A missing watch, unrecognized name, directory change, lost event, oversized read, or failed registration triggers the ordinary check. The same happens outside Linux and on small Node folders where the helper stops. Limits are 4,096 watches, 64 KiB per read and 256 distinct visible paths. A new watch set can authorize checks only after a fresh comparison. If an interrupted or failed check leaves no usable helper, the full policy remains available.
- **This option can miss changes to unrelated files.** Linux inotify can miss writes through shared memory mappings, hard links outside the watched tree, mount changes or remote changes. Reads are still snapshots and the notifications do not refresh query results. Use the default when every observed file must be checked, including with these writers. No setting replaces a cooperative lease or backups.

A caller with its own scan schedule can use `writeCheck: 'targets'` for in-place updates and replacements. This still checks the bytes of all edited files and previously discovered resources, validates the parents and checks for nested collection markers. The journal, identity transaction and revision guards stay in effect. **Unobserved changes to other records or new definitions can affect validation, uniqueness and query results on the next scan.** Call `rescan()` to see them. Structural changes, hold resolution, blocked files, a refused scan or an outstanding move force the complete check. No option automatically imports changes in the background.
