# Connecting Reader, Writer and Obsidian to a local folder

These tests put the [Blood folder process](stdio.md) behind real application modules. The folder holds ordinary Markdown and attachments. The apps make SDK requests over framed standard IO. Every run uses disposable folders. None of the tests sign in, open a personal vault or contact a sync service.

## Reproduce

Use Node 24, npm, Git, Linux and the toolchain in the root README. The optional comparison also needs the [Connect checkout and Rust reference host](stdio.md#checks).

```sh
make sdk-clients            # four client checks with Blood
make sdk-vault              # eleven vault checks with Blood
make sdk-clients-compare    # both hosts, including a separate refusal on Rust
make sdk-vault-compare      # nine pairs and two attachment cases with Blood
make sdk-vault-replay       # reproduce the interrupted upload and test a candidate fix
```

The [runner](../scripts/sdk-clients) reads these Git objects from sibling checkouts. The names in the left column are optional environment variables that override those paths.

| Variable | Default | Commit | Code exercised |
| --- | --- | --- | --- |
| `OBSIDIAN` | `../mdbase-obsidian` | `209625c00fd9bd9a5bb8d0bd45a81cc95a4b2be0` | Page RPC, native sync controller, journal, transfers, moves, conflicts |
| `READER` | `../mdbase-reader` | `598d110dcf51a0bba5ed3ccc1a6a3e6a52c7179f` | Borrowed record client and attachment operations |
| `WRITER` | `../mdbase-writer` | `7912d9230ec113923835ac534e37044fffc72292` | `NextWriterRecords` and the SDK document session |

The runner checks that the three repositories contain the same production SDK 0.9.153, verifies the archive SHA-256 and installs dependencies into `.reference/clients`. The isolated Obsidian build uses its own lockfile, localization compiler and test harness. The runner reads Git objects directly, so existing worktree edits have no effect. Only the replay target applies a proposed change, in a temporary copy inside this project.

## What ran

- [Client checks](../test/clients/clients.test.mjs) use the Obsidian page to import observed file bytes including CRLF, comments and invalid fields. Stale replacements are rejected. Normal creates run field lifecycle processing. Writer edits frontmatter and body and Reader sees those edits. A separate edit saves outside the app while a Writer draft is dirty. The test requires Writer to keep both texts until the caller chooses a resolution. All three cases passed with each host.
- The attachment check transfers 262,241 bytes from Reader to Obsidian. It joins duplicate submissions, retries after forgetting the in-memory request, rejects a stale Reader download, moves the replacement, closes the process and finds the same identity again. Blood supports these operations locally. The comparison separately checks that Connect’s pinned local-only host rejects the first Reader upload with `unavailable` because the writing device is not enrolled. That is a capability difference.
- [Vault checks](../test/clients/vault.test.mjs) drive the plugin’s queued reconciliation pass, message dispatch and actual disk journal. Each device has a separate directory. Both connect to a shared folder over the SDK, one pass at a time. The nine paired cases cover a restart, rename then deletion, five offline edit combinations, an unindexed rename target, and recovery after an invalid type definition. All nine passed on both hosts. A rename alone followed the note’s ID and retained the other device’s edit. Two competing texts survived as separate copies.
- Two more tests with Blood cross the plugin’s 4 MiB pull boundary and recover an accepted upload across a restart. The latter uses an exact snapshot of the device state before the plugin receives the success message.

The [frame fixture](../test/clients/frame.mjs) replaces the app launcher and supplies a ready connection. The page runs over a real `MessageChannel` in Node. The vault tests replace the stock fixture’s mock RPC with the plugin’s own `NativeSync.call`. The fixture supplies an Obsidian filesystem adapter, notices and JSON-compatible YAML parsing, and bypasses vault ownership checks. No Obsidian shell, account service, renderer, enrollment or network transport is exercised.

## Interrupted attachment upload

The unmodified Obsidian client can lose an intervening edit when recovering a successful upload. The [replay test](../test/clients/vault.test.mjs) starts with a real upload. The snapshot point is after the host accepted the file and before Obsidian handled the reply. A fresh plugin instance reads the snapshot’s saved bytes and mutation IDs. This exercises a lost reply using a copy of the journal. The separate [folder recovery tests](stdio.md#checks) kill the host process at commit boundaries.

The page awaits the upload receipt and then requests the **current** file. Another writer may have replaced it between those two events. The original plugin saves the first upload’s byte hash alongside the replacement’s revision. The next comparison treats both histories as current.

| After the lost reply | Pinned Obsidian client | With the candidate change |
| --- | --- | --- |
| No other edits | Resumes once, same file and position | Same |
| Another writer replaces the file | Vault still has the old bytes after two passes | Vault receives the newer bytes |
| Both the vault and the folder change | Vault’s edit replaces the newer folder version | Folder keeps its newer version and the vault keeps a conflict copy |

`make sdk-vault-replay` checks the **two original failure modes explicitly**. Success in this part means they reproduced. The [candidate patch](../test/clients/obsidian-replay.patch) uses the digest of the actual upload as the common ancestor and prevents a second write of the later readback to that baseline. It includes two small tests that can run with Obsidian’s fixture without the Blood host.

With the candidate applied, all 13 Blood vault cases, the 116 original Obsidian sync tests and both new regression tests passed. Applying only the new tests to the original plugin failed both assertions on the baseline revision, without running Blood. The original 20-case host comparison runs from the unmodified source.

This is a local compatibility result. It does not establish how an enrolled service handles this retry. The patch is separate from both the Blood host and the pinned application. No changes have been made to the plugin checkout or a published package.
