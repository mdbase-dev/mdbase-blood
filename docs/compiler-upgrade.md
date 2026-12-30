# Blood 0.0.26 and 0.0.28

Keep 0.0.28. The release Wasm module is 277,766 bytes smaller raw and 44,036 bytes smaller compressed. No Blood source files needed migration. The compatibility checks below passed on both compilers, including opening and recovering each other's databases. The Rust reference still has two known differences when a rejected schema reappears. I found no repeatable large slowdown in the runtime tests. A few queries were slower, and open times varied with load.

Use four Wasm build workers by default on this version. At the previous setting of two requested workers a clean Wasm build took 51.45 vs 78.82 seconds because the old linker ignored the cap. With two actual CPUs the clean build took 68.89 vs 68.49 seconds. In the comparison of the chosen defaults it took 37.97 vs 32.68 seconds. This change is confined to Wasm. Set `BLOOD_JOBS` to keep a stricter limit.

This is separate from the [folder changes](folder-performance.md). Those were made and benchmarked on 0.0.26 first. The tests here change only the toolchain and its corresponding verification package.

The [round data](measurements/README.md) includes individual build times, hot queries, saves and reopens, the order in which the versions ran and machine load.

The hybrid rows here use the benchmark adapter as built for the upgrade. It enabled ordered JSON maps in Connect too, which can change frontmatter order on creation. Both compilers used the same adapter. See [the corrected hybrid comparison](folder-performance.md#corrected-hybrid-on-blood-0028) for a comparison to stock Rust with the original Node serialization.

## What changed

The trial started on 30 December 2026 (UTC) from `821aef2`, including the folder optimizations through `d7f0a93`. Both builds have the same engine source files, manifest, C helpers, Clang workaround and runtime adapters. The installed compiler and standard library, their pin and release checksums, plus the verification package in the model harness, are the version-specific inputs. After the run, the combined SHA-256 of the engine source, manifest and C helper in the two directories matched (`1a2dcbfb2e0e762d1e1bc921d578bf878b8edb46145ea838667a9b939197ab6b`). Each build of the CLI and freestanding Wasm also matched the [artifacts used for timings](measurements/artifacts.csv).

I checked the [0.0.27 notes](https://github.com/anomalyco/blood/releases/tag/v0.0.27), [0.0.27 migration sheet](https://github.com/anomalyco/blood/releases/download/v0.0.27/UPGRADE.md), [0.0.28 notes](https://github.com/anomalyco/blood/releases/tag/v0.0.28) and [0.0.28 migration sheet](https://github.com/anomalyco/blood/releases/download/v0.0.28/UPGRADE.md). I ran the new binary in a separate copy. The downloaded archive was already on hand. From making that copy it took about four minutes to set the four release pins (eight lines), eight minutes to get a clean Wasm artifact and thirteen minutes to commit the host trap fix and its regressions. These are elapsed times in this experiment, with builds and investigation overlapping. The paired measurements and full compatibility reruns took longer.

```sh
export BLOOD_TOOLCHAIN=local BLOOD_STD_STORE="$PWD/.tools/std-store"
.tools/blood rewrite --from 0.0.26 --to 0.0.28 --apply
make check
```

The rewrite changed zero files. It flagged two `.pid()` calls in the journal host and its test probe. Both read the current process ID. Neither uses the changed Unix peer API. The main package has no Blood dependencies. The remaining work involved the release pins and packaging.

- Pin the compiler in `.blood-version` and the hashes for Linux x64, Linux arm64 and macOS arm64 in `scripts/toolchain`. Only Linux x64 was built here.
- Regenerate `models/package.lock` for the upstream `verify` package at `c3b7430d145ebedb7248e0b92a86780d14c8c211`. Check the tag's resolved commit.
- Check the digest of the fetched verification sources and update the separate offline-kit check in `scripts/models.py`. The 41-file digest for v0.0.28 was `19d3ddb37c97c5ac9a5dd500f4c9661581c8759062744ffe36c1ae2da43f4823`.
- Carry the compiler distribution's own notices in the offline kit. The new Unicode notice also covers normalization tables.

One behavior needed attention outside Blood. The 0.0.27 guide says an escaping Wasm trap ends an instance's lifetime. A cleanup call from JavaScript can hide the original error. A small module which traps differently in the request and in cleanup reproduced that on both the replay and session paths. `d0e0c91` preserves the original failure, suppresses later frees and closes, and rejects every sibling session until callers instantiate a fresh module. Malformed input remains recoverable. The trap fix is useful with either release, so both hosts used it during the timings.

Both compilers use the system Clang. Clang 23.1.4 triggered the same warning in both builds. `scripts/clang-safe` still disables loop and SLP vectorization on affected versions.

To prevent a stale local installation from silently labeling a bundle with the wrong compiler, `06bfcc8` compares the active tool's version with `.blood-version` during packaging. The check rejected 0.0.28 under a 0.0.26 label. A clean output directory is still important when switching releases. I initially put a backup of the old installation inside `build`. The compiler read the old migration scripts as application code and failed on the `Migration` declarations. Moving the backup outside the scanned sources fixed the build. The newly built main executable and Wasm module then matched the candidate byte for byte.

## Release artifacts

File sizes on Linux x86-64, with gzip at level 9 and a zero timestamp. The two larger modules use the same Rust storage, protocol and SDK-facing exports, with just the Blood engine changed in the [linked runtime](linked-runtime.md). These sizes apply to the source in the trial. Subsequent features can change them.

| Artifact | 0.0.26 bytes | 0.0.28 bytes | Change |
| --- | ---: | ---: | ---: |
| `mdbase.wasm` | 4,820,608 | 4,542,842 | -5.8% |
| `mdbase.wasm` gzip | 1,675,473 | 1,631,437 | -2.6% |
| `mdbase` | 5,104,128 | 5,050,328 | -1.1% |
| `mdbase-local` | 4,575,280 | 4,563,056 | -0.3% |
| `mdbase-data` | 4,424,496 | 4,398,832 | -0.6% |
| `libmdbase.so` | 4,737,208 | 4,667,576 | -1.5% |
| `libmdbase_local.so` | 5,448,256 | 5,382,592 | -1.2% |
| `connect-runtime.wasm` | 9,762,361 | 9,693,873 | -0.7% |
| `connect-runtime.wasm` gzip | 3,234,660 | 3,214,774 | -0.6% |
| `connect-app-runtime.wasm` | 10,432,652 | 10,364,164 | -0.7% |
| `connect-app-runtime.wasm` gzip | 3,466,527 | 3,444,564 | -0.6% |

After adopting the new pin I rebuilt the binaries in the project root. All three release executables, the Wasm module and both C headers matched the trial byte for byte. The two shared libraries exported the same symbols and sizes. Their bytes differed. The second `libmdbase.so` was 256 bytes larger and `libmdbase_local.so` had the same length with some diagnostic strings in a different order. Use the hashes for the particular build being measured. The ABI checks cover both builds.

## Identical input, separate copies

Same 10,000-note [fixture and procedure](folder-performance.md), with the final host changes in both checkouts. Times are in milliseconds. Each row is a median of four round medians, using seven edits and three fresh opens per round and reversing the full order between rounds. Each open starts a new folder handle in the existing process, with warm OS file caches. Before the edits, the warm queries had 16 warmups and 101 measured requests per round. The result digest covers the query, edits, an outside change and the reopened record. The three Blood folder hosts used the full default save checks. The Rust and hybrid hosts used Connect's own consistency checks. The hybrid uses the same Rust storage and addon with the adjacent compiler-specific Blood planner loaded at runtime. Load is the range of one-minute samples on 16 logical CPUs.

| Host | Blood | Save | Reopen | Through first page | Lookup | Sorted page | Load |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node native | 0.0.26 | 47.08 | 427.66 | 573.82 | 0.19 | 0.59 | 9.1–18.9 |
| Node native | 0.0.28 | 51.95 | 432.98 | 603.21 | 0.23 | 0.94 | 8.6–17.4 |
| Node Wasm | 0.0.26 | 47.29 | 505.86 | 1033.58 | 0.20 | 0.81 | 8.7–16.8 |
| Node Wasm | 0.0.28 | 47.19 | 457.73 | 952.36 | 0.20 | 0.75 | 8.3–17.4 |
| Standalone | 0.0.26 | 69.56 | 246.19 | 407.15 | 0.17 | 0.77 | 8.8–17.8 |
| Standalone | 0.0.28 | 78.49 | 302.23 | 498.49 | 0.19 | 0.90 | 8.9–17.0 |
| Blood planner with Rust storage | 0.0.26 | 8.86 | 278.35 | 290.86 | 2.65 | 9.33 | 8.9–17.1 |
| Blood planner with Rust storage | 0.0.28 | 10.28 | 283.76 | 295.91 | 3.05 | 9.49 | 9.4–17.3 |
| Stock Rust | — | 5.19 | 274.13 | 285.33 | 2.09 | 8.56 | 9.1–17.4 |

The independent runs raised three questions. Hybrid saves took longer in all four rounds on the candidate, the standalone reopen median grew by 56 ms, and the median time for a warm sorted page through Node native rose from 0.59 to 0.94 ms. The total machine load also fell by about half during the run. To move the two samples in each pair closer together, I tested both versions writing the same history.

### Reopen the other version's writes

Each backend used a single disposable folder. A fresh client process loaded the selected version before each timed visit. It opened the collection, verified the previous writer's ID, path, revision, title and file bytes, checked both queries, edited the same note and closed the collection. The order reversed after each pair. Both versions wrote each of two equally long titles the same number of times. The previous revision had to match on disk and through both reads. When comparing equal titles across separate saves, the digest excludes the automatic `dateModified` timestamp and the page comparison elides that one revision. The final edit was checked from the other version. The hybrid opened the same SQLite history with two different planner libraries in separate processes. It had to log one Blood submit and one head decision per save.

The table shows the median within each version and the median of paired differences in ms. A negative difference means the candidate took less time. For each query the visit used four warmups and 25 measured calls. The first read, first lookup and first broad page also appear separately in the [individual measurements](measurements/same-folder.csv).

| Host | Request | 0.0.26 | 0.0.28 | Paired difference | Faster on 0.0.28 |
| --- | --- | ---: | ---: | ---: | ---: |
| Node native | save | 76.51 | 81.13 | 5.878 | 3/12 |
| Node native | reopen | 705.24 | 709.42 | -6.707 | 6/12 |
| Node native | through page | 962.09 | 984.29 | 1.143 | 4/12 |
| Node native | lookup | 0.71 | 0.82 | 0.117 | 2/12 |
| Node native | sorted page | 1.35 | 1.50 | 0.138 | 2/12 |
| Node Wasm | save | 93.40 | 96.07 | 3.393 | 6/12 |
| Node Wasm | reopen | 856.74 | 823.89 | -18.628 | 6/12 |
| Node Wasm | through page | 2105.26 | 1957.48 | -229.872 | 9/12 |
| Node Wasm | lookup | 0.58 | 0.64 | 0.075 | 3/12 |
| Node Wasm | sorted page | 1.45 | 1.51 | 0.132 | 4/12 |
| Standalone | save | 107.98 | 116.16 | 11.032 | 2/12 |
| Standalone | reopen | 502.59 | 543.30 | 26.872 | 3/12 |
| Standalone | through page | 777.82 | 810.13 | 20.745 | 4/12 |
| Standalone | lookup | 0.64 | 0.61 | -0.048 | 9/12 |
| Standalone | sorted page | 1.55 | 1.46 | -0.084 | 8/12 |
| Rust storage | save | 18.43 | 17.95 | 0.006 | 6/12 |
| Rust storage | planner only | 11.49 | 10.72 | -0.155 | 7/12 |
| Rust storage | reopen | 528.57 | 588.20 | 36.449 | 5/12 |
| Rust storage | through page | 545.93 | 608.83 | 42.292 | 4/12 |
| Rust storage | lookup | 3.99 | 3.96 | -0.065 | 9/12 |
| Rust storage | sorted page | 12.66 | 13.22 | 0.674 | 2/12 |

One-minute load by backend. Node native 24.2–26.2, Node Wasm 24.8–25.9, Standalone 24.4–26.1, Rust storage 23.5–25.3.

With Rust storage, the earlier difference in save time did not repeat. Each version was faster in six pairs and the median paired difference was 0.006 ms. The median time in the two Blood calls was 11.49 vs 10.72 ms. For this backend the addon, planner and worker threads all run in the current process, so we can measure process CPU usage as well. It took 18.26 vs 17.36 ms of CPU per save and 426.61 vs 430.41 ms per reopen. The open took 529 vs 588 ms of wall time. The two CPU times were close and scheduling delays were substantial. The open in this configuration is mostly in Rust.

### Standalone saves on a shared machine

In the same-folder run the 0.0.28 standalone host won only two of 12 save pairs. I repeated this on 16 further pairs, this time with nine protected edits per visit. This test measures the first edit separately from the median of eight more. Each edit had to change the actual bytes and return the original ID and the correct revision, and the next opener had to see the preceding final write. The standalone Blood process runs on one thread. On Linux, the benchmark finds that child process by executable path and reads its scheduled CPU time from `/proc/PID/schedstat` outside the request timer. Open CPU time starts at process launch. Wall time includes the Node worker and process startup. The [individual measurements](measurements/same-standalone.csv) include both.

| Operation | 0.0.26 | 0.0.28 | Paired difference | Faster on 0.0.28 |
| --- | ---: | ---: | ---: | ---: |
| Reopen | 619.03 | 630.75 | +20.40 | 5/16 |
| Reopen CPU | 445.89 | 426.46 | -3.19 | 8/16 |
| Through first page | 944.29 | 948.96 | -6.64 | 8/16 |
| First save | 124.20 | 120.65 | -5.54 | 9/16 |
| First save CPU | 108.31 | 108.76 | +0.48 | 8/16 |
| Next eight saves | 120.30 | 118.86 | -2.88 | 9/16 |
| Next eight saves CPU | 109.71 | 106.61 | -1.15 | 8/16 |

The apparent save regression did not repeat. Each compiler used less CPU time in half of the pairs for each of these operations. The candidate finished opening a little later in both tests. Median time to the first page was 4.67 ms longer here. Load was 25.3–28.5.

### One request at a time

With fresh processes, the first Node native and Wasm queries in each 25-call group were separated from the other compiler by an entire open and edit. That run put the warm Node native lookup 0.12 ms and page 0.14 ms behind on the candidate. In the [resident comparison](measurements/resident.csv), two clients stayed open on separate copies. Each operation ran on one, then immediately on the other with the same input. The starting client alternated. One warmup round was excluded. Each of the next 24 rounds had 24 lookups, 24 sorted pages and one protected save per client. Queries had to return the same ordered paths, titles and unchanged revisions. Each save had to agree with its file on disk, preserve its ID and match the other client's Markdown after removing the clock value. Only one client was active at a time.

| Host | Request | 0.0.26 | 0.0.28 | Paired difference | Faster on 0.0.28 |
| --- | --- | ---: | ---: | ---: | ---: |
| Node native | save | 87.87 | 86.25 | 0.197 | 12/24 |
| Node native | lookup | 0.81 | 0.79 | -0.008 | 13/24 |
| Node native | sorted page | 1.91 | 1.94 | -0.029 | 14/24 |
| Node Wasm | save | 88.10 | 84.24 | -2.630 | 15/24 |
| Node Wasm | lookup | 0.46 | 0.46 | -0.010 | 15/24 |
| Node Wasm | sorted page | 1.98 | 2.07 | 0.046 | 8/24 |
| Standalone | save | 119.21 | 114.75 | -4.917 | 17/24 |
| Standalone | lookup | 0.42 | 0.42 | -0.005 | 13/24 |
| Standalone | sorted page | 1.88 | 1.95 | -0.006 | 12/24 |

One-minute load by backend. Node native 27.9–28.1, Node Wasm 28.0–28.9, Standalone 26.8–27.6.

In the closest native comparison, a lookup took 0.81 vs 0.79 ms and a sorted page 1.91 vs 1.94 ms. Each compiler won half the native saves. For Wasm, 0.0.28 finished the sorted page later in 16 of 24 pairs, with a median paired difference of 0.046 ms. Its lookup and save were faster in 15 of 24. This does not support a large general slowdown. Small differences like the Wasm page cost may matter for a client issuing many queries per frame.

### Broader query mix

This second test used 10,000 generated tasks and the in-memory API. It compared all outputs to the reference, including full scans with the index bypassed. Each cell gives the two separate medians in ms (19 requests, then 25 with the compiler positions exchanged). Within each trial the order reversed on every request. Load is sampled at the end of each workload. The `sort` row is a different sort from the folder benchmark.

| Request | Native 0.0.26 | Native 0.0.28 | Wasm 0.0.26 | Wasm 0.0.28 | One-minute load |
| --- | ---: | ---: | ---: | ---: | ---: |
| all | 1.75 / 1.96 | 1.85 / 2.03 | 2.24 / 2.62 | 2.23 / 2.75 | 11.2 / 11.7 |
| lookup | 0.29 / 0.27 | 0.30 / 0.28 | 0.26 / 0.28 | 0.25 / 0.24 | 11.2 / 11.3 |
| range | 3.57 / 3.13 | 3.93 / 2.87 | 5.98 / 5.42 | 6.89 / 5.73 | 11.3 / 11.1 |
| body | 28.56 / 19.57 | 26.33 / 21.23 | 59.28 / 47.02 | 56.56 / 47.50 | 12.9 / 11.0 |
| tags | 22.37 / 28.55 | 23.05 / 30.35 | 54.34 / 71.42 | 51.33 / 61.66 | 12.5 / 12.1 |
| sort | 0.42 / 0.49 | 0.43 / 0.46 | 0.43 / 0.48 | 0.40 / 0.46 | 12.2 / 13.3 |
| projections | 44.63 / 52.64 | 46.37 / 50.52 | 107.50 / 107.70 | 100.76 / 101.22 | 12.7 / 13.2 |
| groups | 22.49 / 19.36 | 23.60 / 18.71 | 49.54 / 41.04 | 48.01 / 39.65 | 12.8 / 12.9 |

All eight workloads agreed with the reference. The native range query and the Wasm tag query changed direction. On 0.0.28 the Wasm range query was 0.91 ms slower on the first run and 0.31 ms slower on the second. Wasm projections were 6–7 ms faster on both runs. These are two samples of each median on a shared machine.

## Clean and incremental builds

Wall and child CPU times in seconds on Linux x86-64. Each clean build used empty object and ThinLTO caches, a fresh output directory, the release standard library and the project's Clang wrapper. Installed tools, the kernel page cache, compression and verification were outside the timer. The two compilers ran one at a time, then in reverse order. Each compiler reproduced the same executable and Wasm bytes in both runs.

| Target | Blood | Workers requested | Wall 1 | Wall 2 | Median CPU | One-minute load |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Native | 0.0.26 | 1 | 81.47 | 82.45 | 83.73 | 11.3–12.1 |
| Native | 0.0.28 | 1 | 76.44 | 84.58 | 82.84 | 11.3–12.5 |
| Wasm | 0.0.26 | 1 | 66.14 | 142.57 | 147.45 | 11.4–36.6 |
| Wasm | 0.0.28 | 1 | 115.14 | 121.84 | 122.92 | 11.6–12.5 |

The first Wasm pair is informative. At load 11.4–12.5 it took 66 vs 115 seconds wall time and 127 vs 119 CPU seconds. The 0.0.26 build passed no job limit to `wasm-ld`. The 0.0.28 build passed `--thinlto-jobs=1`. [Blood's linker change](https://github.com/anomalyco/blood/commit/804d17a060b8093b21ed254d057257c6289a6be7) added that cap and a shared ThinLTO cache for Wasm. This is a real slowdown with a one-worker setting on a quiet multicore machine. During the reversed 0.0.26 link, load climbed from 14.0 to 36.6. That outlier makes the raw medians misleading.

The second comparison uses the previous Makefile default, `BLOOD_JOBS=2`. In addition to the clean builds it recompiles after changing one error string in a disposable copy of `src/replay.blood` and checks the replacement in the output.

| Wasm build | Blood | Wall 1 | Wall 2 | Median CPU | Load |
| --- | --- | ---: | ---: | ---: | ---: |
| Clean | 0.0.26 | 59.98 | 42.93 | 146.00 | 15.3–17.6 |
| Clean | 0.0.28 | 81.87 | 75.77 | 143.93 | 12.9–16.8 |
| One-line edit | 0.0.26 | 4.92 | 3.37 | 6.60 | 16.2–16.8 |
| One-line edit | 0.0.28 | 4.34 | 3.01 | 6.81 | 15.1–16.6 |

The clean build took 51.45 vs 78.82 seconds by the median. That is 27.37 seconds longer on 0.0.28 under the project's usual setting. The one-line rebuild took 4.15 vs 3.68 seconds. A normal change and a build with no cache can have different costs.

### Two actual CPUs

To distinguish the worker setting from the available CPU budget, I repeated the second comparison with Linux CPU affinity restricted to logical CPUs 3 and 5 on different physical cores. This limits both compilers and all their children to the same two CPUs. Other jobs on the machine can still use them.

| Wasm build | Blood | Wall 1 | Wall 2 | Median CPU | Load |
| --- | --- | ---: | ---: | ---: | ---: |
| Clean | 0.0.26 | 70.28 | 67.51 | 118.64 | 10.2–14.0 |
| Clean | 0.0.28 | 69.03 | 67.95 | 118.04 | 10.0–12.4 |
| One-line edit | 0.0.26 | 3.50 | 4.70 | 5.92 | 10.1–13.0 |
| One-line edit | 0.0.28 | 3.34 | 3.08 | 4.93 | 10.0–10.8 |

Under that limit, the clean build took 68.89 vs 68.49 seconds, with 118.64 vs 118.04 CPU seconds. That result supports the worker-limit explanation. The timings do not mean every machine will see the same effect. The uncapped 0.0.26 linker was able to use more than the project's requested two workers on this shared machine.

### Four Wasm workers on 0.0.28

One more paired comparison tested a way to recover the wall time. Keep the original two-worker request on 0.0.26. Request four for Wasm on 0.0.28. The clean linkers had peaks of eight and four runnable threads respectively in Linux `/proc` samples taken at 200 ms intervals. Only the candidate linker received `--thinlto-jobs=4`. Each compiler produced exactly the same Wasm hash as with the one- and two-worker settings.

| Wasm build | Blood | Wall 1 | Wall 2 | Median CPU | Load |
| --- | --- | ---: | ---: | ---: | ---: |
| Clean | 0.0.26 | 40.96 | 34.98 | 120.74 | 10.2–12.4 |
| Clean | 0.0.28 | 33.78 | 31.58 | 114.53 | 10.8–12.0 |
| One-line edit | 0.0.26 | 3.66 | 5.24 | 6.96 | 10.5–12.4 |
| One-line edit | 0.0.28 | 2.25 | 2.25 | 5.21 | 10.8–12.0 |

In these rounds the median clean build took 37.97 vs 32.68 seconds and the one-line rebuild 4.45 vs 2.25 seconds. These are comparisons within this last pair, at lower machine load. The candidate used less total CPU time as well. This measures a change to the worker count in addition to the compiler change.

## Compatibility checks

The two builds expose the same 16 freestanding Wasm exports and have zero imports. Both generated C headers compare byte for byte. The native engine exports the same 12 symbols, and the SQLite library the same 16. Both ran the same database and folder code. The engine and hosted builds produced the same 24 lint advisories.

| Test | 0.0.26 | 0.0.28 |
| --- | ---: | ---: |
| Blood engine and CBOR unit tests | 199 + 2 | 199 + 2 |
| Node host tests, including the three added trap tests | 623 | 623 |
| mdbase standalone specification per native and Wasm target | 504/504 | 504/504 |
| Specification snapshot vendored by Connect, per target | 489/489 | 489/489 |
| Connect wire decoder comparison | 70,420 | 70,420 |
| Journal, storage, local folder and replica interruption tests | 21 + 8 + 6 + 19 | 21 + 8 + 6 + 19 |
| Standalone library, local, peer and checkout tests | 10 + 8 + 29 + 30 | 10 + 8 + 29 + 30 |
| Original Node collection tests per native, Wasm and standalone backend | 35/35 | 35/35 |
| Data CLI parity including 31 nonzero reference exits | 101/101 | 101/101 |
| Typed planner cases on native, Wasm and embedded backends | 20,663 | 20,663 |
| Planner boundary cases per backend | 8,004 | 8,004 |
| Core unit tests per target | 151 | 151 |
| Replica tests with original Rust planner | 1,527 | 1,527 |
| Replica tests entering the planner per Blood target | 464 | 464 |
| Pre-commit read faults retaining the original Markdown per target | 11 | 11 |
| Hosted and local runtime tests per target | 610 + 11 ignored | 610 + 11 ignored |
| Mixed replica histories per backend triple | 275 | 275 |
| SDK runtime tests against each linked planner | 93 | 93 |
| SQLite opens through the SDK, including 20 engine switches | 24 | 24 |
| SDK connector and original app compatibility tests | 74 + 43 × 2 | 74 + 43 × 2 |
| Standalone CEL observations per target | 523 | 523 |
| Workflow results and actual invocations per target | 60 + 23 | 60 + 23 |
| Folder API comparison including 578 rejections per target | 2,122/2,124 | 2,122/2,124 |

The two 11-test verification runs produced byte-identical output, including 16 counterexample traces from intentionally faulty models. The scanner model closed and reopened its SQLite store at each step and matched 3,486 transitions over 249 states, including 776 writes. These are bounded checks. They do not prove correctness for arbitrary folders or inputs.

There were 123 forced writer exits per direction across five combinations of native, Wasm and standalone processes. The other version recovered the folder. In the publication cases it also opened the folder a second time. The tests check UUIDs, historical paths, revision identifiers, link targets, backlink bytes, deletions, held edits, and refusal to guess when a file matches neither side. Another six outside changes between journal publication and commit were refused per direction.

The 0.0.28 allocator used 38.0625 MiB of linear memory after a first sorted page on 10,000 generated tasks, down from 41 MiB without a reserve. The standard host reserves space during a large open, which resulted in 62.625 MiB for both. All four cases stayed at the same high-water mark over three open/query/close cycles in each of three alternating runs (load 13.0–13.5). The figures measure Wasm pages. They exclude the rest of the process. The query digests matched.

These use the [pinned Connect sources](connect-planner.md). Every one of the 464 replica cases entered the substituted planner, totaling 27,929 calls per backend. In the 22 hosted and local suites, 219 tests invoked the planner directly and the matching complete runs had 12,073 calls per backend. The 11 ignored tests are upstream exclusions. We keep the assertions for matching per-thread call counts as well as the test results.

An interrupted ingest case on each version passed all its data checks but tripped our stricter check on call counts. I left that check unchanged. The snapshot observer opens an image of a writer at intervals of 20 ms. When this lands on a pending type declaration it can plan the declaration again. That accounts for two extra head calls, with no new submission. The [controlled replay](connect-planner.md#interrupted-ingest) forces that interval. On both compilers the original process-death and power-loss tests each made 30 submits and 32 head calls, with two byte-identical repeats of the writer's declaration request and reply. On complete matching runs for each target (including a separate Rust and Wasm comparison on the candidate), all four backends made 30 submits and 30 head calls for each case.

Two harness setup issues affected the candidate. The first hosted Rust baseline was missing the test helper `build/host-digests`. Restoring that same binary in the second directory fixed the original digest tests. In the workflow suite, Node canonicalizes the URLs of modules loaded through symlinks. The hook had compared them with the unexpanded reference path in the second checkout. The existing check that Blood was actually called caught this. The hook now uses the canonical path.

The two [folder API](library.md) differences concern a rejected malformed type definition which an outside writer reintroduced. The reference accepts the external edit after a repair. Blood retains the last accepted definition. The two releases agree with one another, including on the deliberate differences.

Both runtime tests loaded the unchanged SDK. The original Rust control in the second checkout once exceeded the suite's 60-second limit at a load of around 21, with 92/93 passing. That was the 7.75 MiB repeated-field case, before the candidate module loaded. The Rust control had the same SHA-256 digest in both checkouts. The limits and test bodies were kept unchanged. At load 8.8–10.5 the rerun passed 93/93 on both, including that case in 45.25 s with original Rust and 31.33 s with the candidate planner. The earlier run with the original Rust module and 0.0.26 took 50.97 s and 33.98 s in that case. These individual observations only check whether the runs fit the original budget.

## Repeating the comparison

Set up sibling checkout directories `old` and `candidate` containing identical source and host adapters, each with its own pinned `.tools/blood`. The [folder comparison](folder-performance.md) lists the fixture and Connect dependencies. Use `f1b33ff` as the common input if repeating the run at this point in the port. On the candidate, apply the four pin changes above. In each checkout run `make setup`, then `make all shared native-library build/host-probe`. Build the [reference](verification.md) and the hybrid once in the old checkout with `make oracle node-oracle node-hybrid`. Give the candidate access to the same `.reference` modules and put an identical copy of `build/hybrid.node` next to its own `build/libmdbase.so`. On Linux, `ldd build/hybrid.node` should show the library from that same root. The same-folder harness checks the actual loaded path.

In the old checkout, point `MDBASE_TEST_DIR` at a private directory on the desired filesystem. Use an empty `BLOOD_CACHE_DIR` outside the Git checkout or let the compiler benchmark allocate disposable caches under the user's cache directory. Its `sourceSha256` field covers the manifest, C helper and all engine sources separately from the version pin. The example below uses CPU IDs from this machine. Use two available logical CPUs on different cores for the affinity test.

```sh
other=../candidate
python3 -B scripts/bench-compiler.py --rounds 2 --jobs 1 . "$other"
python3 -B scripts/bench-compiler.py --rounds 2 --jobs 2 --target wasm --edit . "$other"
taskset -c 3,5 python3 -B scripts/bench-compiler.py --rounds 2 --jobs 2 --target wasm --edit . "$other"
python3 -B scripts/bench-compiler.py --rounds 2 --jobs 2,4 --target wasm --edit . "$other"
node scripts/bench-wasm-heap.mjs --rounds 3 build/mdbase.wasm "$other/build/mdbase.wasm"
node scripts/bench-core.mjs --sizes 500,10000 --runs 19 \
  --binary build/mdbase --candidate "$other/build/mdbase"
node scripts/bench-core.mjs --sizes 10000 --runs 25 \
  --binary "$other/build/mdbase" --candidate build/mdbase
node scripts/bench-pair.mjs --rounds 4 --runs 7 --reopens 3 --warmups 16 --query-runs 101 \
  native26:native native28:native:"$other" wasm28:wasm:"$other" wasm26:wasm \
  standalone26:standalone standalone28:standalone:"$other" \
  hybrid28:hybrid:"$other" hybrid26:hybrid rust:rust
for host in hybrid standalone native wasm
do
  node scripts/bench-swap.mjs --backend "$host" --vault --queries 25 --rounds 12 . "$other"
done
node scripts/bench-swap.mjs --backend standalone --standalone-cpu --vault --queries 5 \
  --rounds 16 --writes 9 . "$other"
for host in native wasm standalone
do
  node scripts/bench-resident.mjs --backend "$host" --rounds 24 --queries 24 --vault . "$other"
done
```

The crash tests create disposable folders. To test upgrade and rollback run this in each checkout, pointing `other` at the opposite checkout.

```sh
make planner-host-tests
make ingest-replay
MDBASE_TEST_WRITER_ROOT="$other" make local-interrupt library-interrupt
```

The alternate checkout only runs the interrupted writer. The current checkout sets up the folder, recovers it and opens it again through both host types. Both roots need their own probe and release builds.
