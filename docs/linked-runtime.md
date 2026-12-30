# A Connect runtime with the Blood planner

This experiment answers a migration question. Can the regular SDK use Blood for writes and then switch back to Connect's Rust planner on the same database?

The two runtimes can open each other's local collections. An application loads one Wasm file in either case. Connect still supplies the SDK, replica, reads, storage protocol and SQL host. Blood handles Core's mutation planner, including the state requests and decisions at each replay stage. The [direct Blood connector](sdk.md) is a separate implementation with its own local storage format.

## Reproduce

Use the compiler from `make setup`, Node.js 22.18 or newer, npm and the Rust `wasm32-unknown-unknown` target. Use a sibling `../mdbase-connect` checkout or set `CONNECT` to a checkout containing `ee2e6890c78ad2f9db1f9870b0f63ce2fb579f03`. The [build](../scripts/build-connect-wasm) uses rcargo when available. All staged edits stay under `.reference`.

```sh
make connect-wasm
make connect-app-wasm
make runtime-sdk
# After changes only to Blood or the Wasm link
make link-connect-wasm
make runtime-sdk RUNTIME_SUITE=switch
```

The [SDK runner](../scripts/runtime-sdk) supports `default`, `app`, `switch` and the default `all`. The first two run tests from the same Connect revision. Its SDK package lock and the [linker's lock](../scripts/linker/package-lock.json) are independent of the default engine.

| Artifact | Reference bytes | Linked bytes | Imports | Exports |
|---|---:|---:|---:|---:|
| `build/connect-runtime.wasm` | 4,924,399 | 9,745,485 | 4 | 14 |
| `build/connect-app-runtime.wasm` | 5,627,811 | 10,415,776 | 5 | 55 |

These are uncompressed sizes of one local build. The reference siblings have a `-reference` suffix. The intermediate `-blood` binaries still need the linker. The `-measured` test binaries expose two extra request counters, which the normal artifacts keep private. Neither the runtime nor the SDK needs an additional JS import from Blood. The standalone `build/mdbase.wasm` remains a zero-import module.

## How the link works

1. Build the original Rust runtime. In a second build, redirect the public planner entry point through the [typed adapter](connect-planner.md) and a pair of [synchronous imports](../scripts/upstream-wasm-planner.rs). There is no fallback on failure.
2. Merge that runtime, a small [WebAssembly bridge](../scripts/linker/planner.wat) and the regular Blood engine with Binaryen. Both engines retain their own allocators and linear memories. The browser must support WebAssembly multi-memory.
3. Copy the encoded request between memories and transfer exactly one length-checked reply. A request is limited to 128 MiB, as is a response. Host JavaScript never parses a number in transit. One decision can require several exchanges when Blood asks for additional state.
4. [Keep only the original public exports](../scripts/linker/seal.mjs), check every import and export name and kind and run the SDK's own ABI check. The original client and the SQL imports stay unchanged. The harness treats an unexpected trap as a failed run.

## What ran

The five default SDK runtime files passed 93 tests on each artifact. They exercise client frames, settings, path-based fields, guarded writes, collaborative record rooms and capture of large drafts. The app runtime also passed the upstream `app-runtime-smoke.mjs` with actual SQLite and a loopback fixture. The latter includes a settings edit to a plausible zone missing from the installed rules. That case exposed a catalog difference now covered in the [Blood tests](../src/settings.blood).

The [switch test](../scripts/linker/switch.mjs) uses two directions and both the measured and sealed builds. It writes records through the actual client, rejects a stale count, renames a linked record, checks the source and identity after reopening, stores a multibyte body, deletes a record and confirms the final update. A separate SQLite handle runs `quick_check`. All four six-open sequences passed on [sqlite-wasm's in-memory filesystem](../scripts/linker/switch-node.mjs).

## Browser storage and interruption tests

Use `make runtime-worker` to build the disposable Worker. The [Chrome driver](../scripts/test-linked-browser.mjs) needs `CDP`, a disposable test browser, `MDBASE_OPFS_DISPOSABLE=1` and Playwright (optionally via `PLAYWRIGHT_PATH`). It serves only in-memory fixtures through route interception inside a fresh context. Each test uses a new random database scope and removes its own pool on completion. No account, public origin, app installation or production data is used.

```sh
node scripts/test-linked-browser.mjs
```

The [Worker](../scripts/linker/switch-worker.mjs) uses the SDK's own OPFS access-handle pool. It checks the SQLite digest, real file handles, clean markers and results across both directions. Chrome passed 24 opens, including ten unclean recoveries after terminating the Worker between confirmation and shutdown. The instrumented instances recorded 48 completed planner exchanges across the four sequences.

The [commit test](../scripts/linker/commit.mjs) starts a separate rename with a wikilink, a relative Markdown link and an unrelated note. It records each call to SQLite `COMMIT`. A fresh trial then stops immediately before or after each such call, blocks inside the Worker and lets the parent terminate it. The other runtime reopens the database, runs the SDK's unclean-open checks and compares every identity, path, document, revision and the visible query inventory.

| Interruption | Rust writer, Blood reader | Blood writer, Rust reader |
|---|---|---|
| Before first commit | Original | Original |
| After first commit | Renamed | Renamed |
| Before second commit | Renamed | Renamed |
| After second commit | Renamed | Renamed |

All eight interrupted writes returned one complete state. No stale link, duplicate record or mixed source was observed. Chrome can briefly hold a sync access handle after terminating a Worker. The driver retries only that specific busy failure during a new pool open. It never retries the write or a failed integrity check.

This is a local compatibility test of a pinned source revision. The larger module, separate memories and serialization add cost. The test does not establish production compatibility, qualify physical power loss, or cover other browsers, remote sync, access control or an upgrade across schema versions.
