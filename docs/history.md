# Record and file history

Use `RecordHistory` to combine observations of complete Markdown records from different editors in a known order. It handles moves, edits, deletions and stale versions by record ID. It records conflicts and can replay the same sequence on another build.

The same history also accepts [file and attachment metadata](files.md), including record transitions. For complete record observations it implements the external document subset of the Connect head planner. Local [editor saves](editor.md) enforce lifecycle actions, schema admission and the reject policy. External observations represent files that have already changed, so they can include broken YAML, conflicting field values and duplicate unique values. They do not trigger lifecycle actions or rewrite links.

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

## Scope

The low-level operation is `{op: "record_history", state, mutations}`. The state has the seed or checkpoint shape. All record changes run inside Blood, including path equivalence, allocation, typed merge and conflict selection. The JS wrapper retains the inputs and checks replay receipts. Use `{op: "history_log", input, archive: true}` with either a raw input or an archive to produce a normalized archive entirely in Blood. Omit `archive` for the final state and receipts. A receipt mismatch reports the first divergent zero-based `index` and omits all state. Use `extend` for bulk changes to avoid serializing an entire checkpoint per observation.

Order and record identity are supplied by the caller. Concurrent submissions in different orders may choose different retained values. This format has no authentication, transport, replication service, wire compatibility, access control, binary attachment storage or catalog mutations. Receipt comparison can detect behavior drift against a trusted archive. It cannot authenticate the original archive or detect coordinated changes to both inputs and receipts.
