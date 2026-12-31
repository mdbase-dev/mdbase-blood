# File and attachment history

A walk note embeds a map. The map moves, another editor deletes an old copy, and the note grows too large for ordinary record indexing before shrinking again. Run the [six changes](../examples/files.json) through the Blood executable or use either end of the pipeline with `node bin/mdbase-blood.mjs`.

```sh
build/mdbase history examples/files.json --archive | build/mdbase history -
```

Check the second effect of entry 2. Its rewritten note now refers to `maps/Ridge.png`. Entry 3 records a conflict with `lost.deleted`. The newer map survives. Entry 4 switches the walk to unindexed Markdown. Entry 5 restores the shorter source at the same ID. The original archive and earlier versions may include private data.

The [SDK connector](sdk.md#files-and-offline-bytes) can use these descriptors with real local bytes in memory, SQLite or IndexedDB. It checks content on storage and download. The planner handles the same operations with only metadata.

For `client.files.upload`, guarded replacement, moving with link repair, streaming reads and deletion against physical files, see [the SDK folder host](stdio.md#attachments-in-a-real-folder). The commands here work with histories and descriptors.

## What the engine knows

Blood tracks an ordered local [record history](history.md). Records, files and deleted holders share one ID namespace. Live holders share one case-folded, normalized path namespace. A file has a path, a kind (`ordinary` or `unindexed_markdown`) and one immutable descriptor. The engine works on the descriptor only. A host supplies trusted metadata, stores the actual bytes, and handles capture, authentication, authorization, network transfers and storage transactions. These operations never read, move or delete a physical attachment.

A checkpoint keeps live file holders by ID in `objects` and deleted ones in `file_tombstones`. Both are omitted when empty. The optional `inclusion` policy has an `include` list of media classes (`image`, `audio`, `video`, `pdf`, `other`), `exclude` directory prefixes and `max_size` in bytes or `null`. Put configuration, definitions and indexed source in `files`. Avoid listing a file holder's path there as well.

- A `blob` descriptor has `revision`, `size`, `blob_id`, `id_epoch` and positive `part_size`.
- An `attachment_v1` descriptor has `revision`, `size`, `collection` (a UUID), `key_epoch`, `attachment_id` and `manifest_hash`.
- Revisions and manifest hashes are `sha256:` plus 64 lowercase hexadecimal digits. File content IDs use the 64 digits alone. The planner makes no claim about possession or authenticity of the declared data. The example values are synthetic.
- Sizes, epochs and part sizes admit unsigned 64-bit integers. Timestamps are signed 64-bit milliseconds. Use `bigint` for integers outside JavaScript's safe range and the supplied lossless JSON helpers for archives.

## Operations

```js
import { RecordHistory, loadEngine, parse } from 'mdbase-blood/node';
import { readFileSync } from 'node:fs';

const input = parse(readFileSync('examples/files.json', 'utf8'));
const log = new RecordHistory(await loadEngine(), input.state);
log.extend(input.mutations.slice(0, 2));
const map = log.file('map');
const receipt = log.append({
  op: 'file_move', id: map.id, from: map.path, to: 'maps/Ridge.png',
  update_refs: true, if_revision: map.content.revision
}, { source: 'api', ifVersion: 2 });
console.log(receipt.effects, log.fileAt('MAPS/RIDGE.PNG'), log.current('walk'));
```

`file(id)`, `fileAt(path)` and `deletedFile(id)` return independent copies or `undefined`. Record lookups stay separate. A live file at a former record path shadows the old alias. `collection()` projects only indexed record sources and text resources.

| Operation | Decision |
| --- | --- |
| `file_put`, `file_attach` | Supply `id`, `path` and a blob or attachment descriptor respectively in `content`. A legacy replacement with the same plaintext revision is a no-op. Resealing an attachment may change the descriptor without changing the plaintext. Optional `mtime` on an attachment must match the mutation's explicit `clock_ms`. |
| `file_move` | Supply `id`, `from`, `to` and optional `update_refs`. Explicit relative or rooted links can resolve to files. Bare wiki names continue to search records. The planner emits the file effect followed by changed referrers in path order. |
| `file_delete` | Supply `id`. A deleted file retains its complete descriptor and path. An absent file produces no effect. |
| `unindexed_markdown_put` | Supply `id`, `path`, `content` and the full `expected` descriptor when replacing an existing oversized file. An unindexed source must exceed 1,048,576 bytes. |
| `record_to_unindexed_markdown` | Supply `id`, `path`, exact `prior_revision` and larger `content`. The indexed note disappears in the same effect that installs the file. |
| `unindexed_markdown_to_record` | Supply `id`, `path`, exact `prior` and a parseable `document` no larger than 1,048,576 UTF-8 bytes. This is a new shorter version. |
| `ordinary_file_to_record` | Promote a file at a newly recognized record path. The supplied `document` must match the captured descriptor's plaintext revision and byte count. The engine checks the full `prior` and keeps source formatting without create lifecycle actions. |
| `ordinary_attachment_continuation` | At such a path, retain the ordinary holder while replacing its exact `prior` with `attachment_v1` content. |
| `sync_settings` | Supply `settings` to replace the inclusion policy. Only API mutations can set it. |
| `conflict_dismiss` | An API acknowledgement of a conflict by `id` and `mutation`. It emits no content effect. Existing archive receipts remain intact. |

## Link spelling on moves

For a synced record rename or file move with `update_refs`, Blood uses the pinned Connect planner’s spelling. It drops a Markdown link’s optional title and trims Unicode space around a wiki target. An anchor or alias keeps its spelling. For example, moving `photo.png` to `Art/new photo.png` turns `![map](/photo.png#top "Atlas")` into `![map](/Art/new%20photo.png#top)` and `![[ /photo.png |200]]` into `![[/Art/new photo.png|200]]`. A local folder save preserves the title and padding. A bare `![[photo.png]]` is never an attachment reference in the planner, even in a client that displays it by filename.

Two root moves need care. When `Notes/B.md` moves to `New.md` and `Notes/New.md` also exists, synced planning can change `[[B]]` in `Notes/A.md` to `[[New]]`, which resolves to the other note. Moving `Art/photo.png` to the root can likewise leave a bare wiki target that no longer selects the file. These spellings match Connect’s recorded bytes. Local folder moves add the leading slash in these cases. Use an explicit `/` target before syncing such a move.

[Historical receipts](history.md#replaying-link-edits) still verify against the complete original decision.

## Preview metadata

Use `{source: 'api', stage: 'submit', details: true}` to include `receipt.details`. The dependency list (`touches`) uses `i:` for an identity, `p:` for a normalized path and `s:settings` for the policy. `link_rewrites` names the referrer, prior text and replacement. `broken_links` lists links whose former target would no longer resolve after submission. At head and during recovery the broken-link list is empty. The ordinary compact receipt remains the default.

## Guards and recovery

An append defaults to `source: 'external'`, `stage: 'head'` and `conflict_mode: 'record'`. Use `source: 'api'` for application file writes. The inclusion policy applies to API uploads. An occupied destination can trigger allocation of a numbered path for external ordinary files. An API move instead fails at the current head. Supplying `if_revision` guards an existing file for a put, move or delete. On a competing replacement or deletion, a stale `base` plaintext revision records both sides. Use `conflict_mode: 'reject'` with API head writes to reject a conflicted mutation.

`stage: 'resurrect'` models replay of previously acknowledged file operations. It can retain both sides, allocate another path or report a skipped operation in `notes`. Kind transitions need a new capture or setup and are never silently replayed. Invalid request shapes still fail. A rejected append or extend leaves the caller's history unchanged.

## Verification

[The differential runner](../scripts/files.mjs) builds the same typed operations for the pinned Rust planner, native Blood and WASM. It compares receipts, effects, conflict values, status, issues exposed as recovery notes, error categories, holder maps and settings. It also transfers checkpoints between the two Blood targets. [Host tests](../test/file-history.test.mjs) cover malformed descriptors, 64-bit boundaries, record byte limits, path reuse and archive verification. This format is local to the port. It does not encode Connect's wire protocol.
