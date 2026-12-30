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

## Saved offline peers

For a complete example run `make exchange` and open `build/exchange.html`. The [walkthrough](../examples/browser/exchange/README.md) covers dropped replies, conflicting edits, stale tabs and archive transfer. `library.removeMany([a.info,b.info,log.info])` removes a group in one transaction only if every identity and version is current.

Use `openBrowserReplicas` to keep a [resident peer or ordered log](replica.md#resident-peers) through reloads. This library has a separate IndexedDB database named `mdbase-blood-replicas/<database>`. It runs in a secure window or worker with IndexedDB, Web Crypto and WebAssembly.

```js
import {openBrowserReplicas} from 'mdbase-blood/browser';

const library=await openBrowserReplicas(wasmBytes,{database:'expedition'});
const options={collection:'survey'};
let field,log;
try {
  const known=new Set((await library.list()).map(row=>row.name));
  field=known.has('Field')?await library.open('Field'):
    await library.create('Field',{...options,device:'phone'});
  log=known.has('Order')?await library.openLog('Order'):
    await library.createLog('Order',options);
  await field.submit('new-station',{op:'create',id:'fern',path:'Fern.md',document:'First sample\n'});
  await field.sync(log);
  console.log(await field.record('Fern.md'),field.info.version);
} finally {
  await field?.close();
  await log?.close();
  library.close();
}
```

Methods follow the async session client. Both `create` and `createLog` also accept `{archive}` from a compatible endpoint on either backend. This is a restore of the same identity. Give a new writer a fresh device ID and the same initial seed instead. `serialize()` produces a complete, portable archive. Keep a separate copy of important work. Local storage can be evicted.

An open handle has its own last published snapshot. Call `refresh()` to load a newer commit from another tab. Serialize calls to `sync` per peer. An outdated writer fails with `concurrent_modification`. Keep draft text before refreshing or closing and review it against the new copy. A removed and recreated name has a new identity and requires an explicit open. To remove a saved copy, use `library.remove(peer.info)` with a current version.

Each successful state change adds one local version, starting with version 1 at creation. A retry with no effect leaves the version alone. The version in `info` controls guards. The sequence in `head` identifies the confirmed log prefix. These can differ even when the queue is empty.

### Replay and interrupted saves

The browser stores a full checked archive and up to 63 command rows. A row links the preceding checksum, collection handle, version, exact command and the result returned by Blood. Only the final checksum is needed in the head. Reopening replays the commands and verifies all of this information. The next change after 64 rows replaces the journal with a new complete archive in one transaction. The archive still includes all confirmed entries and rejected work.

A commit checks the saved identity and version and changes the rows and head together. Engine and digest work happens outside the IndexedDB transaction. If publication fails, queued readers wait for restoration of the old engine. If recovery itself fails the handle stops. Close it and reopen from a known good copy.

A saved log can also accept `extend(archive, {ifVersion})`. This validates a complete [portable transfer](backup.md), proves that the current head is a prefix and publishes its replacement in one transaction. A failed quota check or a competing writer leaves the prior log intact. Use `openBrowserFiles` for the associated immutable attachments. The [offline Editor](offline-editor.md) stages those before advancing the log.

These files are plaintext. Checksums detect accidental damage or different replay results. They provide no authentication, and a malicious writer with database access could replace the entire history. The tests include [a controlled storage adapter](../test/browser-replica.test.mjs) for quota failures, checkpoint interruption, stale snapshots and altered rows.
