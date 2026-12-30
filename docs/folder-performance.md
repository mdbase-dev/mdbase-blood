# Saving and reopening 10,000 notes

## Paired runs

The default whole-folder check became faster in all four rounds for both Node hosts. The native host saved a title in 74 ms, down from 173 ms. Wasm went from 147 to 80 ms. Opening an existing store was about 30% faster for both. Readiness for a single query improved more than readiness for a sorted page. Rust storage was still the fastest way to save and reopen, including with the embedded Blood planner.

| Backend | Save | Reopen | Through first read | Through first lookup | Through first page | Lookup | Sorted page | Load range |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node native before | 173.30 | 1,076.92 | 1,308.92 | 1,316.92 | 1,326.55 | 0.43 | 1.91 | 19.5–25.7 |
| Node native after | 74.32 | 756.50 | 757.73 | 763.37 | 1,059.63 | 0.37 | 1.70 | 19.2–25.1 |
| Node Wasm before | 146.92 | 1,329.33 | 2,489.50 | 2,526.52 | 2,561.75 | 0.48 | 1.76 | 18.3–27.1 |
| Node Wasm after | 80.42 | 907.58 | 910.55 | 929.63 | 2,068.23 | 0.86 | 3.23 | 18.0–27.0 |
| Standalone before | 113.66 | 716.22 | 940.78 | 954.88 | 966.29 | 0.41 | 1.79 | 20.3–23.2 |
| Standalone after | 111.64 | 553.24 | 554.48 | 559.72 | 804.14 | 0.35 | 1.40 | 20.1–21.4 |
| Rust storage with original Blood | 29.28 | 503.02 | 503.63 | 509.40 | 524.93 | 5.21 | 14.85 | 17.8–26.3 |
| Rust storage with revised Blood | 23.81 | 468.29 | 468.74 | 472.80 | 485.10 | 5.76 | 16.63 | 19.5–26.0 |
| Stock Rust | 7.43 | 411.49 | 412.05 | 416.58 | 430.10 | 4.86 | 14.54 | 20.2–25.6 |

Times are in milliseconds. Load is the one-minute system load average sampled during each backend's runs on 16 logical CPUs. The hybrid's per-save planner time fell from 22.81 to 13.81 ms, including the adapter. Whole saves were slower in the first two rounds (34.5 vs 30.9 ms, 30.2 vs 28.2 ms) and faster in the last two (15.8 vs 26.9 ms, 17.4 vs 30.4 ms). The storage comparison below includes a quieter run. The three hosts using Rust storage share the same Rust query implementation.

The short Wasm run includes a real first-use penalty. The first lookup after the first broad query took 16–105 ms because the cold lookup had used a temporary index. To isolate steady state, a second run used `--rounds 4 --runs 5 --reopens 2 --warmups 16 --query-runs 101`. The former and revised Wasm builds took 0.282 and 0.305 ms per lookup and 1.591 and 1.582 ms per sorted page (load 22.5–26.1). The large slowdown in the seven-sample result did not persist. A caller issuing only a few requests still encounters startup costs.

That second run also compared the standalone host above to a further change in `d7f0a93`. Reusing the checked binding path, borrowing existing tables and reading into one reusable buffer brought standalone saves from 114.76 to 99.52 ms and reopen from 694.62 to 510.69 ms. Time through the first page went from 932.96 to 785.51 ms. The load range was 21.6–25.4. It still checks the filename on both sides of each bounded byte comparison.

The before build is `ccbbff9`. The after build is `fbc111b`. Both use Blood 0.0.26. The reference is Connect `ee2e6890c78ad2f9db1f9870b0f63ce2fb579f03`. The initial run, before changing any code, took 159 / 156 / 7.85 ms for a title update and 1,200 / 1,721 / 494 ms to reopen (native / Wasm / Rust). One-minute load was 21.1 to 22.6. The [older numbers](verification.md#real-folder-api) came from an earlier build and a different load. Use the alternating measurements above to estimate the effect of this change.

Each sample starts from a new copy of the same migrated vault on Linux x86-64 tmpfs. The vault has 10,000 notes including 4,200 tasks, 17 type definitions and the collection file. The host is shared. A process runs one backend at a time. Each round reverses the previous order. The table uses medians of the four round medians. Each round has seven warm reads, lookups, sorted queries, scans and full public API title updates per backend. Then it edits a second file externally and measures three cycles of closing the folder and reopening its existing store. Close is outside the timer.

`Through first page` includes open, the first read by ID, a CEL equality lookup and the first 25 open tasks sorted by title and path. This charges deferred work to the backend that does it. The warm queries run after both kinds of query have executed. The harness checks record identities within each copy, compares revisions with actual bytes, verifies the modification timestamp, normalizes that timestamp for comparisons, checks the outside change, the task count and agreement on results. It fingerprints the loaded artifacts before and after the run.

## Where the time went

These separate traces explain the costs. Do not estimate the speedup from them. One-minute load was 20.9–22.6 for the first trace and 11.5–12.3 for the second. Each cell is a median in ms. Stage medians need not add up to the operation median. Startup includes worker creation. The profiler runs only when explicitly loaded.

| Full protected save | Native before | Wasm before | Native after | Wasm after |
| --- | ---: | ---: | ---: | ---: |
| Public update | 130.9 | 113.2 | 53.2 | 57.0 |
| Plan in session | 1.09 | 1.12 | 0.81 | 1.16 |
| Read and hash disk | 95.1 | 84.7 | — | — |
| Hash expected folder | 23.4 | 21.3 | — | — |
| Compare all names and bytes | — | — | 48.4 | 52.5 |

| Reopen existing store | Native before | Wasm before | Native after | Wasm after |
| --- | ---: | ---: | ---: | ---: |
| Public open | 896.7 | 1,096.7 | 466.1 | 527.9 |
| Worker startup | 79.7 | 78.7 | 61.1 | 60.8 |
| Wait for disk snapshot | 193.2 | 188.2 | 82.6 | 85.7 |
| Parse snapshot | 82.0 | 81.8 | 6.3 | 7.1 |
| Receive and join separate bodies | — | — | 43.8 | 44.8 |
| Serialize session requests | 69.4 | 64.3 | 25.7 | 22.4 |
| Admit current history | 174.0 | 231.8 | 94.6 | 121.4 |
| Bind identities | 96.3 | 207.9 | 10.8 | 15.0 |

In the second trace, some disk work overlaps reading SQLite identities. The wait measures the remaining interval. The new snapshot contains metadata and a separate block of UTF-8 bodies. The history loader avoids keeping a second copy of every note. After classifying the current files it can attach an exact, unique path-to-ID mapping in one round. A missing name, changed classification, collision or invalid mapping goes back through the general matcher. A replace at the same path still reads the replacement and computes its revision. This optimization only reuses the identity.

A first record read no longer builds the full query index. A selective literal equality can build a temporary index over a conservative set of candidates. Escaped documents stay eligible. The full evaluator decides each match. A broad query, a computed field, ambiguous comparisons or too many candidates use the full index. Subsequent queries and link walks can still see every record.

## What a save protects

The default for the Node folder API remains `writeCheck: 'folder'`. For suitable Linux folders a [read-only Blood child](../src/folder_guard.blood) retains the exact bytes it sent at open. The native and Wasm Node hosts both use this native filesystem helper. At journal verification it discovers the names again, opens regular files without following the final symlink and compares their current bytes with the accepted view. The child receives committed deltas. No unchanged timestamp, file size or inode can authorize a save. Loss of the helper, incompatible limits or a mismatch sends the host through the ordinary check. A conflict now forces a fresh observation even if the metadata appears unchanged.

The journal, lease, recovery and publication steps remain in place. A writer that ignores the lease can still race the final check. The protection detects pre-existing changes in the observed files, without promising an atomic snapshot of a directory under concurrent outside writes. The optional `writeCheck: 'targets'` can miss unrelated edits. None of the protected timings above use it. The separate standalone SQLite host checks current bytes itself. The Connect measurements use Connect's own storage, reconciliation and concurrency policy.

## Blood planning in Rust storage

[The hybrid build](../scripts/build-node-hybrid) runs the pinned Node package, local host and storage implementation with a test-only planner dispatch in Core. Each timed title update goes through the embedded Blood shared library twice, once at submission and once at the head. A missing dispatch fails the benchmark. Reading storage through the adapter and translating the request and response count toward planner time. This experiment keeps Rust's public query and storage paths.

A control with dispatch enabled and the Rust planner selected took 7.22 ms per save and 422 ms to reopen, versus 6.83 and 430 ms in stock Rust. The original Blood planner took 25.85 and 510 ms in that run. Load ranged from 22.9 to 27.3. The trace showed repeated catalog processing across requests. The resident planner now retains one parsed catalog only for an exact ordered match of resource names and bytes, with bounded size. It skips reuse for resource mutations and rebuilds record and identity state from each observation.

In a second four-round comparison at load 9.2–12.0 the original and revised hybrid took 18.04 and 8.56 ms per save. Time inside the two planner calls fell from 13.36 to 4.89 ms per update. Reopen was 277 and 276 ms. Stock Rust measured 3.93 and 241 ms. Reusing a catalog saves substantial time during edits. Startup still belongs mostly to the storage host.

## Reproduce

Use Node 22.15 or newer, the pinned Connect checkout and the `mdbase-test-vault` fixture (seed 20260224). Set `CONNECT`, `MDBASE_TEST_VAULT` and `MDBASE_TEST_DIR` for other locations. Use a private directory on the intended filesystem. Build the hybrid and reference once. The profile harness uses Node module hooks to add phase markers in memory and checks that the source locations still match.

```sh
make all native-library shared node-oracle node-hybrid
node scripts/bench-local.mjs --vault --reference --runs 7 --reopens 3 --samples
node scripts/bench-pair.mjs --rounds 4 --runs 7 --reopens 3 \
  native:native wasm:wasm direct:standalone storage:hybrid hook:hybrid-control rust:rust \
  >build/folder-runs.jsonl
node --import ./scripts/profile-local.mjs scripts/bench-local.mjs \
  --vault --runs 7 --reopens 3 2>build/folder-phases.log
node scripts/profile-report.mjs build/folder-phases.log native wasm
```

For two builds use `label:backend:root` arguments. Give both roots the same `scripts/bench-local.mjs` and `scripts/folder-fixture.mjs`, matching `lib`, `build` and `package.json` from each build, and access to the same fixture and reference. For the original hybrid use the same `hybrid.node` beside that build's `libmdbase.so`. Per-sample output includes raw durations and load, a result fingerprint and planner counts. The summaries include pooled medians as a check on the round medians.

If an interruption leaves partial JSONL, run the same command with `--resume build/folder-runs.jsonl` and redirect to a **new** file. The harness checks the settings and artifact fingerprints, reuses only completed rounds in order and repeats the interrupted round from its first backend. Keep the source collection and machine unchanged. The result proof covers the exercised operations, so it cannot detect edits to unrelated fixture files.
