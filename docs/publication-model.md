# Finite model of the version 4 journal

In the [opt-in version 4 journal](recovery.md#sqlite-decisions-for-single-edits), one SQLite transaction decides a save, replacing the `committed` marker and the pending row. [The model](../models/src/publication_tests.blood) checks the order of file and database calls. It calls no production code, so it is evidence about the design only. The [cross-host tests](../test/local-publication.mjs) kill real writers and recoveries. The [SDK tests](../test/sdk/publication.mjs) also check durable receipts across retries.

```sh
python3 scripts/models.py --offline --filter 'model: publication'
```

## Scope

One existing Markdown note is updated at the same path. There are no attachments, holds or other notes. A failed attempt can be repeated any number of times, and one update is eventually accepted. Each step is one file or database call in the protocol, such as `move-old`, `sync-old` or `commit`.

- **Kill.** A process can stop after any call, including during any later recovery. Completed calls stay visible.
- **Power cut.** Every name that changed since its directory was last synced independently keeps any of its values since then. A rename that no sync has covered stays atomic.
- **SQL.** A commit can succeed, fail, or succeed without a reply. A commit seen by a new process may still be undone by a power cut until the database is made durable.
- **Other programs.** Once per run, while the journal is active, another program can replace, edit or remove the note, or write through a descriptor opened before the save.
- **Database.** While the host is down, an earlier copy can appear under another inode.

| Configuration | States | Transitions | Depth |
| --- | ---: | ---: | ---: |
| Crashes only | 133 | 486 | 17 |
| With other programs and a copied database | 845 | 3,340 | 20 |
| Also a lost lease, with the fence below | 1,900 | 7,415 | 36 |

Six conditions hold in every state of these configurations.

- With no active journal, the note and the database agree, unless another program or database interfered.
- Once accepted, the new note is at its path, with the same exception.
- Until then the old bytes are at the note or in `0.old`, unless another program destroyed them itself.
- A client told that a save applied can rely on it, and one told that it failed can retry it.
- Bytes from another program remain at the note or in the journal.
- Crashes alone never leave a journal that recovery refuses.

## Requirements

The following rules are necessary for the model to pass.

1. **`COMMIT` must be durable before the host replies or retires the journal.** In `DELETE` mode, SQLite's `synchronous=FULL` does not sync the directory after unlinking its rollback journal. [`EXTRA` does](https://sqlite.org/pragma.html#pragma_synchronous). Both hosts request `EXTRA` while using version 4.
2. **Recovery must make the database durable before acting on a new token.** The previous process may have died between writing the commit and syncing it. This is `settle-db` in the traces. The hosts toggle a barrier bit in the decision row to force a durable write, including on a repeated recovery.
3. **Rollback must sync the note's directory before unlinking `0.old`, even if the old note is already back.** A previous recovery may have died before that sync.
4. **Cleanup must verify `0.old` as well as the live file.** A program with an old descriptor may have written there.
5. **Rollback must verify `0.new` even when the old note is live.** A power cut can drop the new name and keep an edit made through it.
6. **Without a receipt, a lost reply has no answer.** The files stay consistent, but the host must report an unknown outcome.

The third rule also applies to older journals. Both [Blood](../src/journal_recover.blood) and [Node](../lib/journal.mjs) now sync the parent when they find the old file already restored with its backup link still present. Ordinary process-kill tests can miss that gap because the kernel still remembers the restored name.

## Counterexamples

Each control changes one rule. The tests require the exact shortest trace. Those below start after `begin`, and `…` stands for the ordinary steps in between.

| Mistake | Trace ends with | Result |
| --- | --- | --- |
| Publish an unsynced manifest | `power → open` | Recovery is stuck |
| Skip the root sync after publishing | `move-old → power` | Note and journal both gone |
| Skip the journal sync after moving the old note | `… → sync-note → power` | Old bytes lost before the decision |
| Skip the parent sync before the decision | `commit → power` | Accepted note absent |
| Skip the parent sync in rollback | `relink-old → sync-back → release-old → power` | Old bytes lost |
| Trust an already restored note | `relink-old → kill → open → release-old → power` | Old bytes lost |
| Discard before the retirement is durable | `discard → power → open` | Recovery is stuck |
| Seed the token without durability | `power → open` | Recovery is stuck |
| Decide before installing | `sync-old → commit` | Accepted note absent |
| Accept the note without changing the token | `commit → kill → open → unlink-new` | Decided save rolled back |
| Roll back when the SQL outcome is unknown | `commit-reply-lost → unlink-new` | Decided save rolled back |
| Report failure when the SQL outcome is unknown | `commit-reply-lost` | Untrue reply |
| Retire on a commit that is not durable | `commit-reply-lost → close → open → … → retire → power` | New file, old database, no journal |
| Reply to a commit that is not durable | `commit → reply → power` | Confirmed save undone |
| Verify only the live file in cleanup | `commit → outside-old-handle → … → retire` | Outside edit deleted |
| Ignore `0.new` in rollback | `outside-edit → power → open → … → retire` | Outside edit deleted |
| Unlink the replacement without a fresh check | `abort → outside-replace → unlink-new` | Outside edit deleted |
| Ignore the database identity | `commit → reply → kill → copy-db → open → unlink-new` | Confirmed save rolled back |
| Let an unhosted command roll back | `commit → kill → unhosted → unlink-new` | Decided save rolled back |

Omitting the recheck just before SQL changes none of the 845 states. Another program can write right after it anyway. The recheck avoids most needless conflicts, while the checks in cleanup and rollback protect the bytes.

## Lease

If rollback leaves the prior token in place, a writer that stalls before `COMMIT` and loses its lease could still commit after a second host rolls back (`lose-lease → open → unlink-new → late-commit`).

Both hosts first exchange the prior token for an abort token bound to this manifest. Retries recognise the abort and the late SQL update cannot succeed. The model covers one late transaction. An exclusive lease is still necessary for the filesystem operations.

## Progress

Without interference, the client eventually learns that its save applied, despite unlimited kills, power cuts and failed calls. This assumes strong fairness of every ordinary step. Of the 22 steps, only `close` and `discard` can be dropped from that assumption. Without a receipt, a run exists in which the client never gets an answer.

## Limits

- An older database written over the same inode is undetectable. `restore-db` after a confirmed save leaves the prior token in the right file, so recovery would undo the save. A device and inode pair can also be reused. Never restore a state database while a journal is active.
- Checking a file and then unlinking it is a single step here. In a real host another program can still write between the two calls. The `unlink-new` control shows the consequence. Moving the replacement aside and then verifying it would keep those bytes.
- A write through an old descriptor after the last check in cleanup is lost, as with any save that replaces a file.
- After interference recovery refuses, sometimes conservatively. An ordinary edit made while the host is down can block it even after the new note was accepted.
- SHA-256 collisions, torn SQLite pages, file modes, reads during the save and more than one accepted update are not modeled. Token values are symbolic, so the binding of their hash inputs needs separate tests.
- Real filesystems, SQLite and storage hardware are not exercised.
