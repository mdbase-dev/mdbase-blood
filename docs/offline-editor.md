# Local mdbase Editor

Open `build/editor.html` directly in Chrome. The file contains the production Editor application, the mdbase JavaScript SDK and the Blood WebAssembly engine. No local server, account, browser extension or deployed service is needed. This is a development build for experimenting with **copies** of collections.

## A first session

1. The first launch creates a collection called **Field notes**. Open a task, edit the note and wait for the local save to finish. Reload the file and find the edit.
2. Use **Local collections** in the sidebar or press **Alt+Shift+L**. On a narrow screen, go back to the note list to see the button. You can create a blank collection, switch collections or import a folder.
3. **Import folder** copies the selected files. The original directory remains unchanged. Review the file and byte counts before continuing. The importer skips dotfiles, dependencies and nested collections. It rejects ambiguous export paths and limits a folder to 5,000 selected files and 64 MiB. Blood reads the settings to distinguish records from attachments.
4. Use **Download full backup** before closing the browser or moving the HTML file. Open it with **Open log or backup** to restore as a separate copy. Verify the restored copy before removing the original.

The browser stores each device, its log and attachment bytes in IndexedDB. Keep the same browser profile and file location. Local file storage policies vary and clearing site data can remove all local copies. A successful save means the local log accepted the change. Nothing has been sent to Connect. The app can work offline because the generated page contains its scripts, styles, fonts and Wasm. The page policy blocks external network loads.

## Choosing a download

| Menu item | Content | Use |
| --- | --- | --- |
| Download Markdown folder | ZIP with current records, definitions, settings and current attachment bytes | Inspect ordinary files or open a fresh folder elsewhere |
| Download full backup | `.blood` with the complete log and all historical attachment bytes | Restore a copy or continue the same history |
| Download Blood log | `.blood.json` with the full text history and attachment descriptors | Work with a peer that has the corresponding bytes |

The last two formats can contain deleted notes. The full backup can also include deleted files. All three are **plaintext**. Keep them private. See [the backup format and commands](backup.md) for limits, integrity checks and importing existing directories.

## Moving changes through the terminal

Use fresh filenames for binary output. For a downloaded backup, inspect the collection and export a normal Markdown folder.

```sh
build/mdbase backup inspect field.blood
build/mdbase backup zip field.blood > field.zip
```

After a [native edit](backup.md), open **Apply updates** on the original browser collection. Review the changes before applying. The incoming history must extend the exact current head. An older file, divergent history, changed local log or unrelated collection cannot replace the active one. Open a separate copy to inspect it. Large transfers can require considerably more free memory and browser storage than the input file.

## Building locally

Use a local mdbase-connect checkout containing commit `70fda8eee7410ae80b5790860febbe2b2e58edc8`, Node.js 24 or newer, npm and a built Wasm target.

```sh
CONNECT=../mdbase-connect make editor
```

[The build script](../scripts/editor) stages an isolated source tree in `.reference/editor`, checks both SDK tarballs and uses a pinned npm lockfile with installation scripts disabled. The first run requires access to npm or a populated cache. The application and its SDK remain in the local build. The repository, npm package and release archives exclude the staged tree and generated `editor.html`. The [bundle checks](../examples/editor/bundle.mjs) require the original `App.tsx` and `NativeEditorGateway`, reject test helpers, and check that the Wasm module has no imports.

The [local entry point](../examples/editor/local.jsx) supplies the application connection from [the SDK connector](sdk.md). A small local shell replaces the hosted app switcher and service-worker UI. The browser library uses a separate device and log for each collection. It does not authenticate users, join remote rooms or access cloud collections. Use a single writing tab. Interrupted saves can leave pending operations. The download path checks for a stable confirmed snapshot before exporting.

## Application checks

```sh
# Durable storage, reload and reviewed update tests
make editor-storage
# The upstream SDK test helper, unchanged
make editor-reference
# Original UI tests plus the real gateway checks, on both targets
make editor-tests
# Repeat one group, or the companion cases only
MDBASE_SDK_BACKENDS=wasm make editor-tests EDITOR_GROUPS=gateway
make editor-integration
# Replay the stale update and incomplete type against Connect
make editor-planner
```

In the initial run the two Blood targets each passed 436 of 442 original tests. Each also passed six companion cases. Rerunning the previously timed-out CLI test alone succeeded. All 81 collaboration cases ran with the binding, including the one intentional stale-title difference.

The application tests use the pinned Editor source files. [The fixture adapter](../test/sdk/editor-fixture.mjs) supplies the SDK testing helper's controls over real local Blood devices. The default backends are Wasm and the [native library inside Node](embedding.md#nodejs). Set `MDBASE_SDK_BACKENDS=native` to use a CLI for every synchronous test helper operation. Process launch times can exceed a UI assertion's deadline.

The [runner](../test/editor/gate.mjs) enumerates every test before executing small groups, records raw reports under `build/editor-checks`, and accepts only the exact known differences below. Unexpected failures, skipped tests, count changes and changed failure messages fail the run. The companion [gateway tests](../test/editor/real-gateway.test.ts) exercise production-like data independently. No upstream assertions are changed.

| Upstream test | Observed difference |
| --- | --- |
| Two crossing writes to a title | The SDK submits the observed title with conflict rejection. Blood and Connect's Rust planner preserve the newer title. The in-memory helper overwrites it. |
| Names-only typing after fallback | The live catalog still identifies the type version and revision. The in-memory expectation omits both. |
| Retrying a stale or expired body-search cursor, two tests | The helper's unconditional predicate returns two notes lacking the search term. Blood restarts and returns no matches. |
| Creating a type | The fixture omits the required schema. The engine rejects the invalid definition. |
| Installing a reviewed type pack | The fixture seeds a malformed existing type before calling a mocked plan. The planner rejects that seed. |

To exercise the generated file with a disposable Chrome profile, [the browser test](../scripts/test-editor.mjs) accepts `CDP`, `EDITOR_URL`, `PLAYWRIGHT_PATH` and a fixture directory on the browser host. Set `EDITOR_TEST_DISPOSABLE=1` to confirm the profile is disposable and `EDITOR_FOLDER` to point at the folder fixture on that host. It checks native backup and ZIP interoperability, responsive layout, persistence, attachment bytes, review and refusal of older updates. These local tests do not cover the hosted deployment.
