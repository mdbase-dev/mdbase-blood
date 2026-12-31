# Record and file history

Use `RecordHistory` to combine observations of complete Markdown records from different editors in a known order. It handles moves, edits, deletions and stale versions by record ID. It records conflicts and can replay the same sequence on another build.

The same history also accepts [file and attachment metadata](files.md), including record transitions. Use [typed application edits](#plan-application-edits) in the same ordered log. Local [editor saves](editor.md) enforce lifecycle actions, schema admission and the reject policy. External observations represent files that have already changed, so they can include broken YAML, conflicting field values and duplicate unique values. They do not trigger lifecycle actions or rewrite links.

## Try the included example

```sh
node bin/mdbase-blood.mjs history examples/history.json --archive |
  node bin/mdbase-blood.mjs --native history -
```

[The example](../examples/history.json) follows one walk. A laptop changes the trailhead time and moves the note. A phone adds a tag and a return time from an older copy. A conflicting edit and a stale deletion retain the current record and report the competing values. A deletion based on the current bytes succeeds. Another note then takes its place. A late edit restores the walk under `Trips/Creek (2).md`, leaving `Trips/Creek.md` with its new owner.

The standalone `build/mdbase history FILE [--archive]` runs the same examples without Node. It accepts up to 64 MiB of UTF-8 JSON. The command reads JSON from a file or `-`. It does not open or write a collection directory. Pass `--archive` to emit replayable inputs and decisions. Without it, the command prints the resulting state and entries. `verified: true` means it replayed an archive and matched all its recorded decisions. Raw input has no recorded decisions and gives `verified: false`.

## Embed in Node or a browser

```js
import { RecordHistory, loadEngine } from 'mdbase-blood/node';

const engine = await loadEngine();
const log = new RecordHistory(engine, {
  files: { 'start.md': 'Red\nGreen\nBlue\n' },
  ids: { color: 'start.md' }
});
const base = log.current('color');
log.append({ id: 'color', base, new: { path: 'colors.md', document: 'RED\nGreen\nBlue\n' } });
const receipt = log.append({ id: 'color', base, new: { path: 'start.md', document: 'Red\nGreen\nBLUE\n' } });
console.log(receipt.status);                    // merged
console.log(log.lookup('start.md').path);       // colors.md
console.log(log.collection().read('colors.md').body); // RED\nGreen\nBLUE\n

const reopened = RecordHistory.replay(engine, log.serialize());
console.log(reopened.version);                  // 2
```

Browser callers can import `RecordHistory` and `wasmEngine` from `mdbase-blood`. Supply the module bytes to `await wasmEngine(bytes)`. The calls on an open history are synchronous.

- A seed contains a `files` map. Include the collection's configuration and type definitions in it for typed merges. Optional `ids` maps each stable record ID to its current path. Omit this map to use the initial path as each ID. IDs are caller-supplied, nonempty strings and are independent of a frontmatter `id`. Keep assigning the same ID to later observations of that record.
- `current(id)` returns a live record. `deleted(id)` returns the last tombstoned document. `lookup(path)` uses the Blood path key and follows aliases when no live file or record occupies the requested path. Aliases are exposed by this lookup. The independent `Collection` snapshot returned by `collection()` resolves links by its ordinary rules.
- `append(op)` appends one mutation. `append([op1, op2])` runs an ordered group, with a maximum of 1,000 observations and distinct IDs and destination path keys. `extend([{ops}, …])` submits several mutations together. Optional `{ifVersion}` guards the local version. A rejected request leaves the history unchanged. Conflicts are successful recorded decisions.
- Each document observation has `id`, optional `base` and a required `new`. Versions have `path` and `document`. Supply `new: null` with a base to observe a deletion. A deletion from a stale base records a delete conflict. For a replacement without a base the incoming bytes take precedence. `if_revision` is an optional guard on a live document.
- Each receipt reports `applied`, `merged` or `conflicted` plus ordered effects, aliases and all conflict sides. `kept` is the retained side, `lost` is the concurrent alternative and `base` is their common version when available. Missing fields, deleted documents, null values and empty text are distinct.
- `checkpoint()` returns the live files, ID map, tombstones and alias map. Opening that checkpoint with `new RecordHistory(engine, checkpoint)` starts a fresh local version count. `serialize()` includes the initial checkpoint, observations and all receipts for replay. Both can contain deleted or superseded data. Store them with the same care as the collection.

The optional [modification time map](query.md#capture-modification-times) in the initial state uses each mutation’s explicit clock on changes to record bytes. The same behavior is available through [Python](embedding.md#keeping-a-planner-open).

## Keep the planner open

`openHistory` keeps the catalog, ID map, path lookup, text and file holders inside a Blood session. Only the changes and receipts cross the interface for a write. Use `RecordHistory` when you need a complete in-memory log with synchronous methods. The resident planner keeps the current state and returns each receipt to the caller.

```js
import {openHistory} from 'mdbase-blood/node';

const live = await openHistory({files:{'A.md':'---\nstatus: open\n---\n'}},
  {backend:'native', admission:'synced'});
try {
  const update = {op:'update',id:'A.md',patch:{status:'done'}};
  const ifVersion = live.version;
  const review = await live.preview(update,{ifVersion});
  console.log(review.effects);
  await live.submit(update,{ifVersion});
  console.log(await live.query({where:'status == "done"'}));
  const next = await live.checkpoint();
} finally {
  await live.close();
}
```

For browser use, import `openWasmHistory(bytes, state, options)` or call `await wasmHistories(bytes)` once and use the returned factory for multiple isolated histories. Node's `openHistory` defaults to WASM. Every method except the `version` getter is asynchronous. Instances start at version zero and advance once per accepted mutation. A checkpoint contains the state for reopening on either target. Reopening resets the local version.

- `holder(id)`, `deleted(id)` and `lookup(path)` return a record or a file descriptor holder. Path lookups take the live holder first and otherwise follow the alias.
- `submit`, `capture`, `append`, `extend` and `preview` use the same shapes as the synchronous history. A rejected batch restores previous sources, names, aliases, settings and the prior catalog. The optional `ifVersion` check runs inside Blood even when two commands are queued concurrently.
- `read`, `query`, `executeBase` and `plan` use a live collection view. A path-based edit inside `plan` produces a preview. Commit with a typed mutation so the stable IDs and aliases stay consistent.
- The low-level `--session`, C and WASM session interfaces accept `history_open` with `state` and `policy`, then `history_holder` with `id` or `path`, `history_plan` or `history_append` with `mutations`, `plan` with `operations` and `history_checkpoint`. Each response includes `version`. Send `if_version` to condition the next command. Only the history method can modify this snapshot.

To keep edits and retry keys across process restarts, see [durable history for Node](store.md). It stores a local log and can reopen checkpoints with either backend.

## Limit new writes

Use `submit` for application edits and `capture` for new external observations. Both fix the source and stage, check new documents before planning and check every generated record before installing the batch. A failed check leaves the version, files, tombstones and receipts unchanged.

```js
const log = new RecordHistory(engine, {files:{}}, {admission:'synced'});
const note = {path:'Log.md',document:'---\nvisits: 1\n---\nHello!\n'};
const check = log.checkSource(note.path,note.document);
if (!check.valid) throw Error(check.error.details.reason);
log.capture({id:'journal',new:note});
log.submit({op:'update',id:'journal',patch:{visits:2}}, {ifVersion:1});
```

A trusted host selects `synced` (the default) or `local` when opening a history. Synced records can contain up to 1,048,576 UTF-8 bytes including any BOM, frontmatter and body. Local-only collections skip the full-source size cap. Both policies enforce the same frontmatter limits, including the whole YAML source of a `.base` file.

| Dimension | Inclusive maximum |
| --- | ---: |
| Decoded scalar or key, in UTF-8 bytes | 65,536 |
| Values including containers, keys and expanded aliases | 65,536 |
| Depth, starting at one for the root | 32 |
| Estimated allocations for parsing and copying one document, in bytes | 16,777,216 |

`checkSource` tests these limits independently of schema or syntax validity. It reports a footprint or a refusal with the path, dimension, maximum and requested amount. Estimated bytes model Core's portable accounting. They do not measure process memory. A malformed document can stop the parser early. Use the planner for the actual write decision.

`preview`, `append` and `extend` apply the policy when the selected stage is `submit`. Their other stages allow trusted callers to model history and recovery. Do not accept arbitrary stages or policies from an untrusted caller. The `record_writes` engine operation takes a host-selected `policy` and applies it to submissions in a batch. `write_admission` checks a single `path` and `document`. Raw `record_history`, `history_log` and `RecordHistory.replay` reproduce the recorded decisions without applying a new policy. A replayed history uses the host's current policy for subsequent submissions. This choice is independent of archive contents.

## Replaying link edits

A [reference edit](files.md#link-spelling-on-moves) changes the record bytes in a receipt. When reading a verified archive, Blood first tries the current planner. If that fails to reproduce a receipt, it can retry the whole mutation using the previous spelling rules. Only an exact receipt is accepted. Portable archives do not pin the host's local or synced policy, so the reader checks both spellings. An SQLite log has a fixed admission policy and checks only its own. Plain mutation lists without receipts always use the current rules.

The SQLite adapter uses `history_replay` with an equal-length `mutations` and `entries` array. Each mutation is checked before it can affect later entries. On a rejection the session restores every holder, alias, asset and retained body touched by that batch and leaves its version alone. Use `history_append` for new submissions. Keep older binaries available until all devices have upgraded. An older build can reject a new link rewrite.

[Cross-version tests](../test/link-replay.test.mjs) use unchanged decisions from build `8bc5d55`. They cover both admission policies, a late mismatch after cache eviction, an old SQLite log and a new save after restart.

## Plan application edits

[The planner example](../examples/planner.json) creates a task from the bundled type, changes a tag and an emoji, moves the task and rewrites a link. The last edit came from an older view of the task. It marks the task complete while keeping the earlier priority of 1. The conflict records the incoming 4 and the fact that the base had no stored priority.

```sh
build/mdbase history examples/planner.json --archive | build/mdbase history -
```

```js
const log = new RecordHistory(engine, {
  files: { 'Creek.md': 'Follow the creek.\n', 'Day.md': '[[Creek]]\n' },
  ids: { walk: 'Creek.md', diary: 'Day.md' }
});
const change = {
  op: 'rename', id: 'walk', from: 'Creek.md', to: 'Ridge.md', update_refs: true
};
const options = {
  source: 'api', stage: 'submit', details: true,
  clock_ms: Date.now(), ifVersion: log.version
};
const plan = log.preview(change, options);
console.log(plan.details.link_rewrites);  // the diary will point to [[Ridge]]
log.append(change, options);
console.log(log.current('diary').document);
```

`preview` defaults to `source: 'api'`, `stage: 'submit'` and `details: true` and discards the new state. `append` and raw mutations default to `external`, `head` and compact receipts for compatibility with observation logs. Pass the same options to preview and append to get the same decision. Use `ifVersion` on the JS calls to guard the local version. Every `extend` request is atomic from the caller's perspective.

### Record operations

| Operation | Required fields | Behavior |
| --- | --- | --- |
| `create` | `id` and usually `path` | Provide a complete `document` or a `frontmatter` map and `body`. An optional `type` selects a catalog type. A path pattern can supply the path. |
| `update` | `id` | Combine `patch`, `unset`, list `add` and `remove`, and either `body` or `body_edits`. To forbid restoration of a deleted record use `require_live: true`. |
| `rename` | `id`, `from`, `to` | Use `update_refs: true` to rewrite resolved links including self-links. Changes to fields stored in a filename during `update` rewrite references by default. |
| `delete` | `id` | A mismatched `base_revision` records a conflict and keeps the current document. |
| `document` | `id` and `new` | Supply a full version and optional `base`, or a base and `new: null`. The same operation works for API writes and observations of external changes. |

`if_revision` guards the live revision on changes to an existing record. Use a `sha256:` prefix and 64 lowercase hexadecimal digits over the UTF-8 source. For field-level merge, `update.base` is an array of `{key, observed}` entries. Omitting `observed` means that the key was absent. An explicit `null` means it was present and null. `body_edits` use ordered, non-overlapping `{start, end, insert}` ranges in Unicode scalar positions. `end` is exclusive. Supply `body_base` over the original body alone. If that body has changed, include `body_base_text` to let the planner rebase against it.

Lifecycle actions use the mutation's `clock_ms` and optional `timezone` and `local_date`. Pass a fresh 32-byte `seed` encoded as 64 hex digits to generate IDs. All operations in the mutation share a stream. A retry of the same mutation must carry the original inputs. The pure engine never samples the machine clock or random device.

### Unique values

An API write checks `enforce: write` against the persisted values selected before and after the edit. Moving into a governed folder, acquiring a type, or changing an untyped record in a collection-wide comparison can introduce a duplicate. Reordering the same list or changing an unrelated field on a record with an existing duplicate is allowed. In a batch each operation sees earlier effects, and a failure rolls back the batch. External observations can include duplicates. Use validation to find them.

[These checks](verification.md#enforced-uniqueness) are stricter than the pinned Rust planner in some cases. An archive written by an earlier build with an affected mutation can fail verification. Preserve the original archive and use the original build to export the documents before trying a migration.

### Rebase using prior Markdown bodies

A host with older body versions can supply `retained_bodies` on the initial state. Each key is `sha256:` followed by 64 lowercase hex digits over the UTF-8 Markdown body, excluding the frontmatter and BOM. Each value is the exact body. The history rejects mismatched digests before applying any operation.

To keep recent bodies automatically, add a window to the initial state. Both limits are positive integers. With no `body_cache` there is no automatic retention.

```js
const state = {
  files: {'Note.md':'one\ntwo\nthree\n'},
  body_cache: {max_entries:64, max_bytes:4 * 1024 * 1024}
};
```

After a mutation succeeds, the window takes the previous body of each changed or deleted Markdown record. It ignores unchanged text, already stored versions and individual bodies larger than the byte limit. Entries leave in insertion order until both limits hold. The next mutation in a batch can use a newly retained version. Previews and rejected batches restore the old window, including any evictions. The `oldest_first` array on a checkpoint preserves the order. Each version is checked against its digest at open. Versions pinned separately in `retained_bodies` stay available outside this budget.

This limits the planner’s body lookup. A full archive also contains the initial state and past mutations, which may include old or deleted text.

When an update names a `body_base`, the planner looks first at the current body, then at `body_base_text` on the operation, then in the retained bodies. The receipt reports store hits with their original zero-based operation positions. To send an accepted edit to another host without the same store, copy the recovered text into the outgoing mutation.

```js
const ops = structuredClone(pendingEdits);
const receipt = log.submit(ops, {details:true});
for (const {op_index, text} of receipt.details.base_text_fills) {
  ops[op_index].body_base_text = text;
}
```

The in-memory history preserves the supplied store in its checkpoints and archives. It does not save additional bodies automatically. Pass only versions you intend to include in those copies. Original receipts and input edits remain unchanged.

### Decisions

- `submit` can reject a new API change for a record error at validation level `error`. Use `warn` or `off` to change schema admission. Enforced uniqueness still applies. Detailed receipts include [affected paths, IDs, issues and link changes](files.md#preview-metadata).
- `head` evaluates an ordered operation against the current state. Record validation issues can be reported here even when an equivalent submission would fail. Set `conflict_mode: 'reject'` to refuse a batch containing a recorded conflict.
- `resurrect` handles an acknowledged change replayed against a different head. It can recover a deleted record, allocate a free name or retain competing values and record the decision in `notes`. If lifecycle now fails, recovery keeps the draft before that action sequence and reports the issue. Invalid shapes fail before this recovery logic runs.

## Change the registry in a mutation

Use `{op: 'resource_put', path, document}` or `{op: 'resource_delete', path}` with `source: 'api'`. Both support `base_revision`. A put also accepts `must_not_exist: true` in place of the revision guard. The separate [collection API](resources.md) calls the resource source `doc`.

All resource changes together determine which paths are eligible before and after the batch, including schemas added by a contract or retired by a lock change. Record operations still observe the definitions installed before their position in the batch. For example, a create that selects a newly installed type must follow its definition. Consecutive resource writes form a group. Submission permits at most eight groups separated by other operations. `details.ends_batch` is true even for an accepted resource no-op.

Changing the type folder or the set of record extensions does not assign or retire IDs. A checkpoint uses `pinned_roles: true` if classification by filename alone would reinterpret its contents. Preserve the ID and holder maps when saving checkpoints. `collection()` independently evaluates the current files under the latest configuration.

History operates on logical keys. They are collection-relative UTF-8 paths up to 1,024 bytes, with no empty segments, traversal, control characters, backslashes or root `.mdbase` namespace. Disk hosts impose additional portability checks. For example, a receipt may name `_types/aux.txt`, a device name on Windows. Use the directory writer to check physical paths. Do not apply receipt paths directly to disk.

## Scope

The low-level operation is `{op: "record_history", state, mutations}`. The state has the seed or checkpoint shape. All record changes run inside Blood, including path equivalence, allocation, typed merge and conflict selection. The JS wrapper retains the inputs and checks replay receipts. Use `{op: "history_log", input, archive: true}` with either a raw input or an archive to produce a normalized archive entirely in Blood. Omit `archive` for the final state and receipts. A receipt mismatch reports the first divergent zero-based `index` and omits all state. Use `extend` for bulk changes to avoid serializing an entire checkpoint per observation.

Order and record identity are supplied by the caller. Concurrent submissions in different orders may choose different retained values. This format has no authentication, transport, replication service, wire compatibility, access control, or binary attachment storage. Receipt comparison can detect behavior drift against a trusted archive. It cannot authenticate the original archive or detect coordinated changes to both inputs and receipts.
