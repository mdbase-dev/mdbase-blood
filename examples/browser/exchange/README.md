# Creek survey

Run `make exchange` at the repository root, then open `build/exchange.html` directly in Chrome. This self-contained file embeds Blood's WebAssembly module and runs it inside a worker. It needs IndexedDB and Web Crypto. No server or network is involved.

## Miss a reply

1. Click **Try an edit & move**. Field changes a title while Desk renames the file. Each device has one local edit. Expand **Itinerary.md** to see the different links.
2. Check **Drop next reply** and **Sync both**. The shared log now has one confirmed change. Field still shows its queued edit.
3. Reload the page, then **Sync desk** and **Sync both**. Both settle on entry 2. The rename, title edit and reference update survive. **Source** shows the original frontmatter comment.

## Compare two versions

Click **Create a conflict**, then **Sync both**. Choose the title to keep and click **Save resolution & sync**. The log records your choice. The original edits remain in the exported history.

You can also edit either title, status or Markdown body yourself. **Queue edit** or Ctrl/⌘ + Enter persists the change locally. Unqueued drafts live in the page. Queue conflicting edits to the same line and the same title before syncing. You can choose each side independently. An unrelated status edit made afterwards survives the review.

The worker validates each task with the collection planner. It then queues the exact before and after documents as external editor observations. This gives overlapping body changes the same review behavior as outside file edits. Renames use an API operation with reference updates. A resolution combines an optional revision-checked update and a conflict dismissal in a single mutation. The shared log and each device commit independently. A later failed save leaves earlier commits intact.

## Move between clients

**Archives** exports each device or the shared log as a separate JSON file. The [standalone terminal command](../../../docs/exchange.md) works directly on the downloads. The [replica API](../../../docs/replica.md) opens these directly on native and WASM. An exported device includes pending and rejected requests. The log only includes accepted entries. Load a compatible extended log, then **Sync both**. The page checks that it can replay the archive, that it continues the current history and that the example task is still readable. It appends up to 64 new entries in one transaction. It limits imports to 12 MiB. Existing queued changes remain on each device.

Use trusted, disposable files only. This example has one task editor and a related itinerary. It keeps everything in plain text, including historical values. Hashes help detect damage and divergent histories. They provide no authentication. This is an experimental format separate from Connect's wire and on-disk formats.

## Storage

Each browser profile and origin has its own storage. Some browsers isolate individual file URLs. **Refresh** reads changes from another tab. A stale save preserves your draft. Copy it out before discarding it and refreshing. After **Reset**, an older tab needs a page reload. Clearing site data, eviction or private browsing can erase your copies. Keep downloaded backups outside the browser.

## Testing

`node --test test/browser-exchange.test.mjs` runs the worker actions with real WASM, a storage adapter and a native peer. The [optional browser test](../../../scripts/test-exchange.mjs) drives a disposable Chrome profile over CDP. Set `CDP` to its endpoint, `EXCHANGE_URL` to the local file URL on that machine, and `EXCHANGE_TEST_RESET=1` to allow deleting the example data. Install Playwright separately or set `PLAYWRIGHT_PATH`. On a remote desk set `DESK` to read its downloaded files. The test opens two tabs and checks stale writes, refreshes, lost replies, desktop and narrow layouts and conflict resolution. It runs the [terminal walkthrough](../../../docs/exchange.md) on Chrome's downloads. It then checks out the extended log into a temporary Markdown folder, saves an edit in an ordinary text file, returns the updated log to the browser and verifies the re-exported Markdown bytes and backlink with native Blood.
