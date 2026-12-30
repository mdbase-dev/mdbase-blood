# Saved browser collections

The [offline example](../examples/browser/README.md) works from a single HTML file. To embed the same storage in another web application, import `mdbase-blood/browser` from the [local package](../README.md#embed-it). Supply the bundled WASM bytes or a compiled module. The API runs in a window or a dedicated worker with IndexedDB, WebAssembly and `crypto.randomUUID`. Prefer a worker when you have many documents.

```js
import {openBrowserLibrary} from 'mdbase-blood/browser';

const library = await openBrowserLibrary(wasmBytes, {database:'fieldwork'});
let notes;
try {
  const known = (await library.list()).find(item => item.name === 'Survey');
  notes = known ? await library.open(known.name) :
    await library.create('Survey', {
      'Trail.md':'---\nstatus: open\n---\nTake a reading.\n'
    });

  const note = await notes.read('Trail.md');
  const edit = {op:'update', path:note.path, if_revision:note.revision,
    patch:{status:'done'}};
  const review = await notes.plan(edit);
  if (review.valid) {
    const saved = await notes.run(edit, {ifVersion:review.version});
    if (!saved.valid) throw Error('Review this change again');
  }
  console.log(notes.info, await notes.query({where:'status == "done"'}));
} finally {
  await notes?.close();
  library.close();
}
```

The [type definitions](../lib/browser.d.mts) extend the [session API](sessions.md). Each library opens a separate IndexedDB database under `mdbase-blood/` plus the supplied database name. The default name is `library`. Each named collection has a random identity, an incrementing version starting at 1, a count of source files, total UTF-8 path and content bytes, and creation and update timestamps in Unix milliseconds. A library can host several sessions at once.

## Save and reopen

- `library.create(name, files, options)` validates a collection in Blood and stores the exact file map. An existing name gives `already_exists`. Creation never overwrites a copy. Leading and trailing spaces in the name are trimmed.
- `library.list()` reads collection metadata. `library.open(name)` loads a snapshot, preserves file order and observation times, and creates a fresh Blood session. Subsequent reads see that snapshot plus this session's own commits.
- `session.plan` is read-only. `run`, the convenience methods, `sync` and `observe` automatically persist successful changes. A caller can serialize a backup from `await session.snapshot()`, or use `snapshotWithTimes()` and an encoder that preserves large integers.
- `session.refresh()` explicitly loads a newer version. It returns false if already current. Deleting and recreating the same name gives `replaced`, so the old tab must open the replacement explicitly.
- `library.remove(session.info)` requires the current identity and version. This removes the whole copy. Close sessions before `library.close()`. Closing a session waits for its pending commands.

## Stale writes and failures

Ordinary validation errors and a mismatched local `ifVersion` give the usual session responses. A storage conflict rejects the promise with `error.code === 'concurrent_modification'`. Preserve the editor's draft before refreshing. Compare the latest source with the original revision and preview a merge or save a separate copy. A blind retry can erase someone else's work.

Each changing command first runs on the private WASM session. The host compares the resulting snapshot with the previous one. It then checks the expected identity and version and writes changed rows and the new head in **one IndexedDB transaction**. A change of position can rewrite rows even if their text stayed the same. Saves are serialized within a session. A successful reply is issued after the transaction completes. A failed transaction restores the last committed local snapshot before accepting more commands. A failure during restoration leaves the session unusable. Reopen from storage in that case.

The browser controls quota, eviction and the lifetime of an origin. Storage access can be unavailable, especially for a file URL or private browsing. This is local plaintext accessible to scripts with the same origin. Keep independent backups. The browser library does not synchronize devices, save attachments or monitor a folder. Large collections need enough memory for the source map, engine and transient snapshots. The offline example also limits imports and saved copies to 15,000 files and 24 MiB of path and source bytes.
