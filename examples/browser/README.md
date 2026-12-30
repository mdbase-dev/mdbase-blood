# Offline collection browser

For offline editing on two devices, lost replies and a shared log, see the [Creek survey example](exchange/README.md). The same build creates both pages.

Build from the repository root with `make playground`, then open `build/playground.html` as a local file. There is no development server or package install. Use a current desktop browser with WebAssembly and dedicated workers. The generated HTML embeds the WASM binary, the example files, a worker, scripts, styles and licenses.

## Try the engine

1. In Field survey, choose **Check permits**. Compare its source with **Properties**. The task type supplies a priority of 3.
2. Open **Print maps** and use the note menu to rename it to `Tasks/Survey maps.md`. Inspect the planned updates. Apply the rename, check the link in **Check permits**, then use **Undo**.
3. On **Print maps**, choose **Merge another edit** from the note menu, then **Load example edits** and **Compare**. Choose the incoming priority and the current body. The preview keeps both tag additions. Apply in memory and undo to recover the original bytes.
4. Try `status == "open" && priority <= 2`. Sort by a column or choose fields such as `title, raw.priority, file.folder`. The counter includes matches outside the current page.
5. Switch to **Project hours**. Choose **Upcoming** to see `hours * 60` from the saved Bases formula. Open **Source** to inspect the view file.
6. Switch to **10,000 observations** to exercise the same worker with a larger collection.

## Save across reloads

The initial collection lives in memory. Choose **Open → Browser copies → Save in this browser**, name the copy, then **Save copy**. Use **Save note** for any draft still open in the editor. Edits, renames, merges, undo and redo now update that named copy. Reloading starts with the example. Select **Open → Browser copies** and choose a name to reopen it. **Remove** deletes only the selected browser copy. The current copy stays available in the open tab until you leave.

Storage uses [IndexedDB](../../docs/browser.md) in the current browser profile. Text is unencrypted. Browser settings, eviction, a different origin or moving the HTML file may make copies inaccessible. Export important work separately. If two tabs edit one saved collection, the second tab to save will get a warning and keep its draft. Save under another name to branch from that tab's version, or copy the draft aside and reopen the latest version.

## Merging your own edits

The current side is the last saved version of the selected note. Supply two complete sources, the original the editors shared and the incoming copy, by pasting or opening local files. The original defaults to the preceding in-memory save for that path if it is still in undo history. An unsaved draft appears in the incoming box. Review both inputs before comparing. If a copy moved, expand **File paths** to supply the two collection-relative paths. The preview covers the resulting Markdown and any incoming link changes.

Cancel leaves the main editor as it was. The change goes into the local session only after **Apply merge**. The browser limits comparisons to 2 MiB per input file and 250 conflicts. The [CLI and bindings](../../docs/editor.md#review-and-resolve-a-conflict) expose the same Blood decisions for larger reviews.

## Your files

Open a trusted copy of a small collection or import an exported JSON snapshot. A folder import reads up to 15,000 UTF-8 files and 24 MiB, covering Markdown, YAML, JSON and Bases files. It skips dot paths and `node_modules`. Other extensions, attachments and filesystem metadata are outside this example. Export includes every imported text file, including schemas and configuration, as a path-to-text JSON map. Keep the export as private as the original collection.

Undo and redo retain up to 40 changes subject to a text budget. Reloading drops unsaved drafts and undo history. **Export JSON** saves a portable copy. For a single note, use **Download source** in its menu. Use the [directory adapter](../../docs/recovery.md) to plan actual file edits.

## Implementation

[workspace.mjs](workspace.mjs) uses a [resident session](../../docs/sessions.md). A worker processes commands in order. A reviewed rename or deletion applies the approved byte changes against the exact preview version. Stale previews are rejected. [app.mjs](app.mjs) handles the DOM, syntax colors, file selection and downloads. Source text is rendered without interpreting embedded HTML. CEL evaluation, type rules, record writes, linked renames and Bases execution run in Blood.

The build uses isolated closures for the small set of named ES module imports used by the worker. This lets the HTML load a classic Blob worker on a local file origin. Rebuild after changing the engine or the example. The HTML policy disables network connections. Imported input can still exhaust resources. This is a local demo for trusted data.

The Node suite exercises the real worker command handler against WASM. The optional [Chrome check](../../scripts/test-browser.mjs) uses Playwright to open a disposable tab on a dedicated test browser via `CDP`. Supply `PLAYGROUND_URL` as a local file URL on the browser machine and `PLAYWRIGHT_PATH` as the path to an existing Playwright package if required. It writes screenshots under `build/browser-tests/` and downloads one sample snapshot in the test browser.
