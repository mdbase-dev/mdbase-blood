# TaskNotes and Editor in one file

`build/workspace.html` is a local experiment. Open it in a recent desktop Chrome or Chromium. It contains TaskNotes, mdbase Editor, both applications' SDK clients and **one copy of the Blood Wasm engine**. Nothing needs a server, account or an installation. The page blocks external network requests and does not register a service worker. Use disposable collections.

## See a change move between applications

1. The first launch creates **Fieldwork**, with five ordinary tasks and a saved view sorted by due date. Type a sixth task in **Add to Fieldwork** and press Enter.
2. Open the new task. Use **Attach file** to add a sample file. Close the details panel.
3. Click **TaskNotes** in the top left. On a narrow screen use **More → mdbase apps**. The shortcut **Alt+Shift+L** also opens local collections.
4. Choose **Open in Editor**. Select the new task under All notes, and add text to the Markdown body.
5. Open the collection name in Editor's sidebar and select **Open in TaskNotes**. Open the task to see the text and attachment.
6. Use **Download Markdown folder** for the current files, or **Download full backup** to keep history. Backups contain deleted records and old versions. Store them privately.

The applications share a local device and an ordered log in IndexedDB. Switching runs the outgoing application's save checks, waits for local acknowledgement, and then reloads the other application against the same device. The name of the selected collection goes through session storage. The documents do not. Each application runs alone and keeps its own navigation state. No database export, polling service or second engine is used for this handoff.

The two individual files `build/tasknotes.html` and `build/editor.html` also work independently. Browser policies for downloaded files differ, including the identity and persistence of storage for `file:` URLs. Use the combined file to switch apps. Changing the path or profile may change what is visible. Clearing site data or closing a private browsing session may erase local data. Back up first. Use a single tab for edits.

## Collections

The sample dates are relative to the first launch. A collection created from TaskNotes gets the declared type packs with no sample records. Editor can create an empty collection. To add an existing folder, use **Import folder**. This reads a copy. It never updates the original. The [Editor guide](offline-editor.md) covers import limits, backup review and the native commands.

When a collection needs TaskNotes definitions, review its pack statuses before applying. The five packs are read from the pinned application manifest. The launcher plans the complete sequence against a disposable copy of the device. This accounts for every preceding change to the shared `mdbase.lock.yaml`. The real SDK applies each original reviewed digest, so an intervening change can still produce a conflict. A pack that cannot be applied blocks the action. Each approved pack is committed separately under its own preconditions. An interruption can leave some packs installed. Reopen the collection to reassess it. The launcher does not force a replacement.

A [full backup](backup.md) interoperates with `build/mdbase backup`. Select **Apply updates** to review a newer copy with an exact shared prefix. A divergent log needs a separate import. Newer updates use the same collection ID. Do not treat a backup as an access-controlled or encrypted container.

## Build from source

The app integrations are optional. The Blood engine has no dependency on either app. For a build with local checkouts use Node 24, npm, pnpm 10.7 and the normal Blood setup.

```sh
make setup
CONNECT=../mdbase-connect TASKNOTES=../tasknotes-app make workspace
TASKNOTES=../tasknotes-app make tasknotes-tests
```

`make tasknotes-app` builds TaskNotes alone. The [script](../scripts/tasknotes-app) extracts [TaskNotes 1.0.12](https://github.com/callumalpass/tasknotes-app/tree/753338e2a2aaf8b9c1af40583d1e02f925195314) from Git, checks the lockfile and the vendored SDK 0.9.143 archive and stages only the needed code and build inputs in a disposable directory. `MDBASE_APP_STAGE` overrides the parent directory. It uses `rpnpm` when available or a local frozen pnpm install. The first install needs registry access or a populated cache. See [Editor](offline-editor.md) for the separate Editor pin and its SDK 0.9.146.

The [launcher](../examples/tasknotes/local.jsx) calls the production `NextTaskRepository` and `OpenedCollection`. It supplies the local SDK client, collection picker and feedback context. The [bundler](../examples/tasknotes/bundle.mjs) packages fonts and the icon, adapts the built-in fragment router for a downloaded file, and excludes the separate hosted entry point. It fails if a worker, extra script, unbundled stylesheet, test fixture or import-dependent engine would be needed. The application repositories, source selectors, SDK operations and Blood planning paths are the same ones used by the tests.

## Verification

`make tasknotes-tests` runs [direct application integration tests](../test/tasknotes/blood.test.ts) against the real Wasm module. To run the original upstream storage tests alongside them, set `TASKNOTES_GROUPS` as below.

```sh
make tasknotes-tests TASKNOTES_GROUPS='src/storage/next-repository.test.ts src/storage/next-bases-repository.test.ts src/storage/next-scratchpads.test.ts'
```

Six cases exercise the repository through Blood Wasm, including staged multi-pack review, stale rejection, scratchpad history, time entries, bulk edits and a saved view. The original 119 checks use the test setup provided by TaskNotes. They establish a baseline for that checkout. Count the direct integration tests separately.

[The browser test](../scripts/test-workspace.mjs) connects Playwright over `CDP` to a dedicated disposable Chrome desktop. Set `TASKNOTES_TEST_DISPOSABLE=1`, `WORKSPACE_URL` to the absolute `file:///` URL on that desktop, and optionally `PLAYWRIGHT_PATH`. Set `DESK` when the download directory is on the remote desk. It uses a clean context, checks that drafts block a switch, tests the real view, attachment, phone layout, both apps and a native edit, and compares the full backup bytes before closing its context.

Account services, external app directories, remote collaboration, notification delivery, cloud imports, device permissions and production sync are outside this local build. Controls that depend on those services may still appear. This file is for private local testing with access to the upstream code. None of the downloaded applications or SDK tarballs is in the engine distribution.

## Native folder tests

`make tasknotes-folder` runs [eight direct tests](../test/tasknotes/stdio-app.test.ts)
against the production TaskNotes repository and SDK 0.9.143. They install
five packs with eleven contracts, then exercise real Markdown files, a
saved view, time tracking, task updates and deletion, scratchpad rotation,
reopening, outside edits and rejected writes. All eight passed on Blood
and on Connect's local Rust runtime.

`make tasknotes-compare` runs three original TaskNotes storage suites
twice on Linux. One run uses the [Connect test host](../scripts/reference-stdio.rs)
and the other uses `mdbase-data`. Each gets a separate copy of TaskNotes
and fresh folders. The [fixture](../test/tasknotes/contract-fixture.ts)
replaces the in-memory host, writes seed notes to disk, requests a scan
after outside edits and forwards the test's fake date to the child process.
The assertions, production repository, SDK and installed definitions
are unchanged. The [comparison](../scripts/test-tasknotes-contract.py)
checks every test name, outcome, failing assertion and error category.

**Both passed 35 of 39.** Six reminder cases and one running timer case
passed on both. Four contract tests make assumptions about the in-memory
fixture that differ from both folder hosts.

| Upstream expectation | What the folder hosts did |
| --- | --- |
| Old projection keeps the prior default | Recomputed the inherited value after the model changed. The Markdown stayed byte-for-byte the same. |
| A frozen clock makes new tasks tie on update time | Advanced each accepted write by at least a millisecond. Sorting by time affected the order before the path tie-breaker. |
| Skipping an occurrence fails because there is no skipped status | Used the installed `cancelled` status and updated the parent. |
| An edit preserves a status outside the allowed values | Opened the file and rejected the edit with `invalid_record` until the status was corrected. |

The eight direct tests include explicit assertions for these cases. The
comparison fails if any result changes, including an unexpected pass.
`scripts/tasknotes-app folder-contract` runs the original assertions on
Blood alone and currently exits nonzero. Logs are in `build/tasknotes-contract-{blood,connect}.log`.
