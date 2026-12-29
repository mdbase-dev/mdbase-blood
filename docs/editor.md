# Saving a document from an editor

Keep the original path and source text from `read`, including frontmatter, byte order mark and line endings. Pass that base and the edited text to `save`. The engine reads the current document from the snapshot and merges all three. A conflict leaves that operation's files unchanged.

## JavaScript

```js
import { openSession } from 'mdbase-blood/node';

const db = await openSession({ 'note.md': 'first\nmiddle\nlast\n' });
try {
  const base = await db.read('note.md');
  await db.sync({ 'note.md': 'FIRST\nmiddle\nlast\n' });
  const saved = await db.save('note.md', base, 'first\nmiddle\nLAST\n');
  console.log(saved.document); // FIRST\nmiddle\nLAST\n
} finally {
  await db.close();
}
```

`Collection.save` is synchronous. `Session.save` is asynchronous. Both throw on rejection. Read `error.cause.results[0].error` for the engine's diagnostic. Python's `session.save(path, base, document, **options)` returns a record or raises `MdbaseError` with the response in `reply`.

Use `plan` or `run` for structured results without exceptions. This is the underlying operation for every binding.

```json
{
  "op": "save",
  "path": "note.md",
  "base": { "path": "note.md", "document": "first\nmiddle\nlast\n" },
  "document": "first\nmiddle\nLAST\n"
}
```

- `path` locates the live record. The caller is responsible for identity. If a note moved while the editor was open, pass its current path and keep the original in `base.path`. The engine has no durable record IDs or tombstones. A missing current path gives `not_found`, and it cannot tell if a different note has replaced the old one at the same path.
- `to` is the editor's proposed path and defaults to `base.path`. If only the other side moved, its move survives. If both sides moved to different paths the save reports a conflict. Set `update_refs: true` to rewrite incoming links after a move. A save leaves other files alone by default.
- `base.revision`, when provided, checks consistency of the supplied base bytes. `if_revision` is a separate precondition on the current bytes. For a merge across an intervening edit, omit `if_revision` or supply the revision of the newer snapshot. Session `ifVersion` on `plan` or `run` can guard the whole collection.
- Supply a complete document. A patch, unset list or body edit mixed into the same request is invalid. `create`, `update`, `rename` and `delete` remain available for operations without a merge base.

## Directory CLI

Use source files outside the collection for the two editor versions. The live path is relative to the collection. Input filenames are relative to the shell's working directory.

```sh
node bin/mdbase-blood.mjs -C notes save entry.md edited.md --base original.md
node bin/mdbase-blood.mjs -C notes save entry.md - --base original.md --apply < edited.md
```

`--base-path` identifies the path at open time. `--to` requests a move, `--update-refs` requests link rewrites and `--if-revision` guards the current source. One editor file may be `-` for standard input. Invalid UTF-8 is rejected. Each invocation takes a fresh snapshot. Use `openDirectory(...).plan(op)` and the returned `apply()` when approval must bind to the exact preview. The [journal](recovery.md) checks the starting snapshot again.

## Merge and rejection order

The engine projects filename-stored fields into the proposed path before comparing moves. It combines independent field edits using the collection's merge strategies, then combines disjoint body edits. Lifecycle actions run on the merged draft. The result is checked for path collisions, membership, record validity and uniqueness before committing.

An overlapping body edit fails immediately. A collision or validation failure can take precedence over an unresolved field or path conflict. For a merge conflict, `error.code` is `concurrent_modification` and `error.details.conflicts` contains the losing and retained data. Each entry names a `kind` and carries `base`, `first` (live) and `second` (editor) sides. A field side uses `{ value }` or `{ missing: true }`. Other sides use `{ text }`. A failed revision precondition has `details.reason` equal to `revision`.

The local save follows Connect's API reject policy. No conflict history, aliases or resurrection are persisted. Even with relaxed schema validation, a local editor save rejects unparsable output. The pure `merge_records` operation remains available for callers that want a proposed document with conflicts for manual review.
