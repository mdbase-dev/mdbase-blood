# Recover a local edit

If a writer stops during a commit, the directory host refuses to open the collection while `.mdbase-blood-txn` is present. Leave the journal in place. Stop other editors of the same directory and make a copy, including hidden files, before attempting recovery on valuable data.

```sh
bin/mdbase-blood.mjs -C /path/to/collection recover
bin/mdbase-blood.mjs -C /path/to/collection recover --apply
bin/mdbase-blood.mjs -C /path/to/collection validate
```

The first command inspects only. A `clean` result means there is no active journal. For `interrupted`, the command lists the paths where it would remove a new file, restore a backup, replace an installed file with its backup, or leave the path untouched. For `committed` the installed state stays in place and the remaining work is cleanup. The second command checks the journal again and performs the indicated action. The Node equivalent is `recoverDirectory(engine, directory, {apply:true})`. Omitting the third argument gives a preview.

Use the same local host that started the write. Unknown owners, live process IDs, a different host, missing evidence, external edits and unexpected journal files can block recovery. In that case keep the journal and the currently visible files. The manifest associates a path with a numbered `.old` backup and a `.new` replacement when present. A numbered file can still be hardlinked to a live file. Copy it to a separate recovery location before inspecting or modifying it. Never edit the journal's files in place.

## Protocol

1. Write the replacements and a versioned manifest to a private directory on the same filesystem. Flush the new files and directory, then publish the directory by rename. A second writer cannot replace this nonempty directory.
2. Rescan the collection and compare the original source bytes with the snapshot used for planning. Move original files to numbered backups and install replacements using exclusive hard links. Flush the affected directories.
3. Link the manifest to `committed`. The marker separates rollback from preserving the new state. Release links to live files before retiring the directory by rename. Remove the private retired directory.
4. On recovery, check the names, file types, sizes, SHA-256 digests, hard link identities and owner evidence. Preview all paths before changing any. Create a unique pending owner file, verify that the manifest still matches the inspected journal, then hard-link the pending file into an exclusive recovery slot and recheck the journal. This ordering prevents delayed recovery from claiming a newer writer's transaction. If a recovering process dies, another process can repeat the inspection and claim the next slot.

A crash before publication or after retirement can leave private directories named `.mdbase-blood-preparing-*` or `.mdbase-blood-retired-*`. They may contain private copies of files. They are ignored by discovery and are outside the active journal. Empty new folders may survive an interrupted edit.

This protocol assumes a local POSIX filesystem with reliable rename, hard links and directory sync. Tests exercise actual process kills during commits and recovery on Linux. They do not simulate controller failures or physical power loss. The lock coordinates cooperating hosts only. Other programs can observe a partially applied transaction or race filesystem calls. Mode bits are preserved on replaced files. Ownership, ACLs and extended attributes can change. Avoid writing to shared network volumes or directories controlled by untrusted users.
