# Saving and reopening 10,000 notes

## How soon can I use the folder?

For an app that **edits one task at a time** and needs default write protection, keep Connect's Rust storage. On Linux, [notification checks](#linux-notification-checks) can change that choice if all writers generate local events. A protected title edit on this machine took 7.25 ms with stock Connect and 11.81 ms with Blood planning the same operation over that store. The split took longer in all eight rounds. The timers inside the Blood planner adapter accounted for 5.25 ms of the 11.81 ms. The difference between the two host times is smaller because the stock host also has to plan the edit.

For an app that **opens a document and makes many queries**, the standalone Blood host is worth testing. It could open the existing collection and find a specific note sooner than Connect in all eight rounds. Asking for the first sorted page changed the result. Standalone paid roughly 200 ms to make more of the collection queryable, then served the same page in about 1.6 ms. Connect took about 14 ms for each repeat but returned the first page sooner. No UI, process launch of the parent Node program or rendering was timed.

[Eight alternating rounds](measurements/current-rounds.csv), on 30 December 2026, through `f77bfd1` using [these binaries](measurements/current-digests.csv), Blood 0.0.28 and Node 22.22.0. Median elapsed milliseconds from the public collection API. The two middle columns that include the first query and first sorted page are cumulative from the start of reopen.

| Host | Save | First open | Reopen | Through ID filter | Through sorted page | Warm ID filter | Warm sorted page |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Blood process, one reader | 84.43 | 575 | 387 | 395 | 593 | 0.33 | 1.63 |
| Blood process, four readers | 69.23 | 606 | 416 | 423 | 638 | 0.34 | 1.55 |
| Node folder, native Blood | 74.79 | 1,022 | 826 | 834 | 1,039 | 0.38 | 1.72 |
| Node folder, Wasm Blood | 73.56 | 1,303 | 1,064 | 1,089 | 1,413 | 0.32 | 1.68 |
| Blood planning, Connect storage | 11.81 | 10,208 | 460 | 469 | 486 | 5.00 | 14.66 |
| Stock Connect | 7.25 | 9,396 | 445 | 453 | 477 | 4.98 | 14.19 |

Each visit used a new process and independent tmpfs copy with the same migrated 10,000 notes (4,200 tasks), 17 definitions and configuration. First open includes building any persistent store. Reopen uses that store after edits, an outside change and close. The client gets one document, issues a one-result ID filter, then requests the first 25 open tasks sorted by title and path. A warm ID filter is a query, distinct from reading a known record directly. Each visit reports the median of 13 title updates, three reopens and 51 calls per warm query. The proof of the compared reads, query pages, edited bytes (clock normalized), outside revision and reopened results matched all 48 times.

The comparison uses each host's default protections. Blood checks the entire folder on save. Connect uses its own publication and ingest rules. Four readers keep the same checks and saved time in seven of eight paired visits. One-minute machine load varied from 15.78 to 29.85 on 16 logical CPUs, so the lower-load [reader comparison](#concurrent-checks-before-a-save) is more useful for estimating the effect of parallelism. Small differences such as which Rust-backed host reopens faster are inconclusive. This is a test with a RAM filesystem and warm system caches. Disk flushes, cold disk reads, and collections with a different schema mix can give different results.

```sh
make all build/mdbase-local node-oracle shared node-hybrid
MDBASE_TEST_DIR=/dev/shm node --no-warnings scripts/bench-pair.mjs \
  --rounds 8 --runs 13 --reopens 3 --query-runs 51 --warmups 9 \
  native:native standalone:standalone:.:1 four:standalone:.:4 \
  wasm:wasm storage:hybrid rust:rust
```

## Opening a Node folder

Fresh native and Wasm sessions now receive the original file bytes and a [compact table of paths and modification times](architecture.md#opening-a-node-folder). The reader opens a file once, reads through that descriptor and rechecks the directory entry. The worker builds the identity map while the folder is being read. A Wasm worker can also reuse compiled code across isolated instances. Refreshes with held versions still use the ordinary history adapter. Full checks on saves remain the default.

[Eight alternating rounds](measurements/startup-rounds.csv) on 31 December 2026 compared the [preserved hosts](measurements/startup-digests.csv) from `83f8802` and `29cb4bc`. All times are milliseconds. Each visit opened a new copy of the same 10,000-note fixture, ran 13 protected edits and reopened it three times. The first page includes a record read, ID filter and 25 open tasks ordered by title and path. Load ranged from 12.56 to 21.11 on 16 logical CPUs with Node 22.22.0, Blood 0.0.28 and tmpfs.

| Node host | First open | Reopen | Through first page | Warm page | Save |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native before | 539 | 444 | 557 | 0.67 | 53.61 |
| Native after | 442 | 345 | 449 | 0.75 | 53.87 |
| Wasm before | 628 | 442 | 592 | 0.76 | 46.27 |
| Wasm after | 524 | 383 | 539 | 0.76 | 49.88 |

Reopen improved in seven native pairs and six Wasm pairs. Time through the first sorted page improved in seven and five. All 32 visits matched on results. To investigate the higher Wasm save median, [12 more alternating pairs](measurements/startup-repeat-rounds.csv) used [the same binaries](measurements/startup-repeat-digests.csv) with 19 writes per visit and load 8.53–12.47. Reopen moved from 471 to 331 ms and time through the first page from 623 to 466 ms, both faster in 11 pairs. The direction reversed for save medians, from 49.37 to 46.95 ms, with each build faster six times. These runs support a startup improvement. There is no consistent change in protected save times.

To reproduce with a previously built tree at `$OLD` and the current build in the working directory, run the following from the latter. The reporter validates the recorded executable and host digests against both trees, so run it before rebuilding.

```sh
node scripts/bench-pair.mjs --rounds 8 --runs 13 --reopens 3 --query-runs 51 --warmups 9 \
  native-old:native:"$OLD" native:native wasm:wasm wasm-old:wasm:"$OLD" > build/startup.log
node scripts/bench-report.mjs build/startup.log build/startup
node scripts/bench-pair.mjs --rounds 12 --runs 19 --reopens 3 --query-runs 51 --warmups 9 \
  wasm-old:wasm:"$OLD" wasm:wasm > build/startup-repeat.log
node scripts/bench-report.mjs build/startup-repeat.log build/startup-repeat
```

## Linux notification checks

For an editor on a local Linux filesystem with known writers, `writeCheck: 'events'` is almost as fast as checking the targets alone. It caught ordinary edits elsewhere in the folder during the [interruption and outside-edit tests](recovery.md#hosted-folder-save-checks). **Keep the default if missing a change is unacceptable.** Linux can omit events for mapped writes, remote updates, mount changes or edits made through an outside hard link. A missing journal rename, overflow indication, directory change or uncertain coverage causes a full check. These shortcuts apply only to ordinary updates and replacements. The file journal, SQLite recovery, checks of targets and checks of known schema files stay in place.

[Eight rounds](measurements/events-rounds.csv), 31 December 2026, `83f8802` with [these binaries](measurements/events-digests.csv). The same collection of 10,000 notes, including 4,200 tasks, public API, Node 22.22.0, Blood 0.0.28 and RAM filesystem as above. Each process did 13 updates after initial queries and rescans. The first edit is separated from the median of the next twelve because the cost of initializing a write path matters to an editor. Each cell is a median across eight visits, in milliseconds. The first and repeat columns need not average to the overall median.

| Host | Check | Save | First edit | Repeat edit | Reopen | Through sorted page | Warm page |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Standalone | Full folder | 71.48 | 76.63 | 71.26 | 291 | 423 | 1.44 |
| Standalone | Notifications | 2.53 | 2.99 | 2.47 | 304 | 449 | 1.29 |
| Standalone | Targets | 2.45 | 2.72 | 2.45 | 270 | 402 | 1.17 |
| Node native | Full folder | 59.98 | 63.55 | 60.17 | 575 | 695 | 1.32 |
| Node native | Notifications | 5.24 | 10.44 | 5.08 | 565 | 700 | 1.25 |
| Node Wasm | Full folder | 59.57 | 74.83 | 58.84 | 616 | 810 | 1.15 |
| Node Wasm | Notifications | 4.77 | 22.08 | 4.76 | 697 | 896 | 1.18 |
| Blood with Connect storage | Connect | 7.71 | 10.05 | 7.57 | 300 | 311 | 9.68 |
| Stock Connect | Connect | 5.48 | 7.26 | 5.45 | 309 | 322 | 9.38 |

All 72 result checks agreed. The direction reversed every round. The one-minute load ranged from 8.86 to 14.46 on 16 logical CPUs. Notifications saved time in all 24 within-host comparisons. Standalone with notifications finished the save sooner than stock Connect eight times and reached the first sorted page sooner only once. Reopen and query timings moved in both directions. The Blood planner with Connect storage accounted for 3.45 ms per save in its two planning calls. The results compare distinct protection policies. Only compare the two Connect rows to isolate the planner on the same storage.

```sh
MDBASE_TEST_DIR=/dev/shm node --no-warnings scripts/bench-pair.mjs \
  --rounds 8 --runs 13 --reopens 3 --query-runs 51 --warmups 9 \
  native:native native-events:native+events wasm:wasm wasm-events:wasm+events \
  standalone:standalone local-events:standalone+events local-targets:standalone+targets \
  storage:hybrid rust:rust > build/compare-events.log
node scripts/bench-report.mjs build/compare-events.log build/events
```

The report checks the input digests, alternating order, sample counts, medians, planner counts and matching result proofs before writing the round and digest tables.

## Notification checks in an SDK client

On 31 December 2026 the same SDK client opened a mixed folder of 10,000 notes, read a task, paged through 25 sorted results and published five guarded title edits per visit. It validated the bytes and the receipt, including after reopening with the other compatible host. The two Blood processes used one reader and the same binary. Only the write policy changed. The two Connect processes shared their own storage. The production SDK was 0.9.146 with Connect `70fda8ee`, Node 22.22.0 and Blood 0.0.28.

These are medians of eight rotating rounds in milliseconds on Linux. [Memory-backed results](measurements/sdk-events.jsonl) had load 8.43–8.64 on 16 logical CPUs. The [shared NVMe drive](measurements/sdk-events-nvme.jsonl) used ext4, with load 14.27–18.00, nice level 7 and idle I/O priority so other users had preference. These are two operating conditions. The difference also includes contention and scheduling.

| Process | tmpfs save | tmpfs reopen | tmpfs through page | tmpfs warm page | SSD save | SSD reopen | SSD through page | SSD warm page |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock Connect | 4.30 | 235 | 243 | 6.53 | 349 | 590 | 606 | 11.06 |
| Connect with Blood planning | 6.21 | 235 | 243 | 8.30 | 340 | 735 | 753 | 11.37 |
| Standalone Blood, full check | 59.47 | 172 | 283 | 3.80 | 816 | 353 | 486 | 8.24 |
| Standalone Blood, notifications | 2.18 | 190 | 305 | 4.02 | 725 | 348 | 487 | 6.39 |

Notifications beat stock Connect on save latency in all eight tmpfs pairs. A [12-round repeat](measurements/sdk-events-repeat.jsonl) with nine writes per visit and load 8.24–9.73 found the same ordering in 11 pairs. The medians were 2.93 ms with notifications, 5.61 with stock Connect, 6.58 with Blood planning inside Connect and 64.52 with full checks. The three comparisons together verified 828 publications across 136 opens.

On the contended drive Connect won every save pair against both standalone modes. Both Connect planners spent similar time saving in that run. For a desktop app where commits must survive interruption, keep the storage layer in the comparison. The faster tmpfs case can hide most of the costs the application will pay.

### Waiting for durable writes

The [Linux sync probe](../test/sync-profile.c) measures elapsed time inside the real `fsync` and `fdatasync` calls. The driver counts only calls entirely within an individual SDK publication. It records file classes and elapsed nanoseconds without paths. A [separate SSD run](measurements/sdk-sync-nvme.jsonl) used 100 notes to reduce scanning costs, four rounds and five edits per visit at load 17.44–21.04. The table uses 20 individual edits per host. The fraction is summed sync time over summed publication time. Concurrent calls could overlap.

| Process | Typical sync calls | Median save | Median time in sync calls | Fraction |
| --- | ---: | ---: | ---: | ---: |
| Stock Connect | 6 | 374 ms | 367 ms | 94.6% |
| Standalone Blood, full check | 18 | 974 ms | 962 ms | 99.2% |
| Standalone Blood, notifications | 18 | 886 ms | 880 ms | 99.2% |
| Notifications and SQLite WAL | 12 | 801 ms | 796 ms | 99.3% |

A usual Blood edit waited for 10 file or directory syncs and two SQLite transactions of four calls each. With SQLite WAL, those two transactions typically cost one call each. The first edit after reopening used two more calls. Both configurations set `synchronous=FULL`. The WAL trial used an explicitly configured disposable database. The folder journal, commit marker and outside-write protection remained in place. See [how to select the SQLite journal](recovery.md#choosing-the-sqlite-journal).

```sh
make sdk-storage-bench BENCH_ARGS='vault 8 5 --events' > build/ssd.log
node scripts/report-sdk-storage.mjs build/ssd.log --build build
make sdk-storage-bench BENCH_ARGS='100 4 5 --syncs' > build/sync.log
node scripts/report-sdk-storage.mjs build/sync.log --build build
```

Use `MDBASE_TEST_DIR` to choose a private directory on the desired filesystem. Pass `--save output.jsonl` to keep validated samples. The timing probe requires Linux and a C compiler. For the reference SSD run we first built the binaries, then executed `ionice --class idle nice -n 7 scripts/sdk-tests storage-bench vault 8 5 --events` and a separate `100 4 5 --syncs` run. Do not compare different runs as if the drive queue or CPU load were fixed.

## One SDK client across four processes

The [thin-client benchmark](../test/sdk/bench-storage.mjs) uses the same released SDK and request flow for all four processes. Stock Connect and the hybrid take turns writing **the same SQLite history and files**. Blood's own one- and four-reader hosts share a second folder and its persistent state. The four-reader configuration is optional. Blood uses whole-folder guards. Connect uses its own local ingest and publication rules. No network service, watches or remote acknowledgements are involved.

[Eight rounds](measurements/sdk-storage.jsonl) on 30 December 2026 used Connect `ee2e6890`, SDK 0.9.138, Node 22.22, Blood 0.0.28 and the migrated 10,000 notes including 4,200 tasks. Data and state lived on tmpfs. Load ranged from 22.02 to 23.23 on 16 logical CPUs. Each number is a median in ms across visits.

| Host | Reopen | Through first page | Warm page | First save | Next four | All five |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock Connect | 426 | 441 | 12.66 | 9.26 | 7.44 | 7.62 |
| Connect with Blood planning | 435 | 450 | 13.91 | 16.27 | 9.37 | 9.63 |
| Standalone Blood | 306 | 491 | 8.65 | 86.52 | 85.91 | 85.26 |
| Standalone Blood, four readers | 296 | 416 | 8.79 | 70.10 | 70.94 | 70.41 |

Stock Connect won all eight paired saves against the hybrid. The hybrid won all eight against standalone Blood. A [second run](measurements/sdk-storage-repeat.jsonl) under load 24.00–25.52 repeated both results. Median saves were 8.03, 9.54, 86.34 and 73.78 ms in table order. The two Connect builds share the entire read path. Their relative order on reopen changed frequently. The standalone host opens quickly and computes more on the first query.

Each run had one warm-up cycle, 32 measured visits in rotating order, and four read-only verification visits. The 40 opens include process startup and client handshake. Time through the first page includes a get by path followed by 25 open tasks ordered by title and path. A warm page is the median of five more requests. A save times a guarded title change through local publication. Confirmation can arrive separately. The repeat run checks both promises independently. Each visit checks the previous receipt, stable identities and original revisions, including after switches. The benchmark checks every sorted page against a full scan and all 180 saves against the returned record, the next get and the file on disk. For comparing identical titles across hosts only, it checks the generated `dateModified` against the clock and substitutes a constant for that line. All guards and revision checks still cover the original bytes.

### Why the first hybrid edit costs more

[Planner traces](measurements/sdk-planning.jsonl) alternate a single update in a fresh process with nine updates in another process on the same history. The submit and head decisions together took 6.84 ms for the first update, 34.55 ms for nine. Subtracting within each pair and dividing by eight gives an estimated 3.43 ms per subsequent update. The first edit sent 46,003 request bytes over the embedded planner boundary. The next eight added 78,864 bytes in total. The first exchange supplies type definitions. Once the catalog is resident, later calls can reference it. No catalog lookup missed. The timings include the adapter, exclude process startup and storage, and come from a separate run under load 23.28–23.98. A second [independent trace](measurements/sdk-planning.csv) under load 25.38–25.92 gave 8.65 and 4.01 ms respectively for first and subsequent edits.

### Running the comparison

```sh
make sdk-hybrid
make sdk-storage-bench BENCH_ARGS='100 4 3'
make sdk-storage-bench BENCH_ARGS='vault 8 5'
make sdk-storage-bench BENCH_ARGS='vault 8 9 --profile'
```

The first number can be a synthetic note count. `vault` uses the sibling test vault, with import outside the measured rounds. The remaining numbers set rounds and writes. Set `MDBASE_TEST_DIR` to select the filesystem. Profiling uses only the two Connect hosts and emits per-process counts and nanoseconds in the result. Use the commit containing this benchmark for the original dependency versions.

`make sdk-storage-bench` stages two isolated builds of Connect's local replica with the [same transport](../scripts/reference-stdio.rs). The hybrid hooks the Core planner and loads the Blood library in process. `make sdk-hybrid` runs the comparison suites against this modified host. With SDK 0.9.138, 13 receipt and outside-edit tests passed. The [production clients](clients.md) using SDK 0.9.153 passed eight app tests and 20 vault tests, including the comparisons which expect different attachment support. These suites also exercise the standalone host. Their hybrid logs recorded 68, 14 and 38 submissions respectively, with 31, 13 and 37 head checks. The runner fails on missing or malformed evidence. Neither test process ships in the ordinary npm package.

## A task edit with Blood planning and Connect storage

This earlier comparison uses the same Connect reader, indexes, SQLite history and serialization for all four clients. They differ in how they plan changes. A title save on a 10,000-note vault took **10.20 ms with Blood and 6.48 ms with the original Rust planner**. The new Blood path saved 2.94 ms over the previous hybrid in the same run. The gap is small enough to try in an application. Stock Rust remains faster here.

[Eight rounds](measurements/draft-rounds.csv) alternate forward and reverse order. Every visit uses a separate copy on tmpfs with 10,000 notes, 17 definitions and the configuration. Each cell is a median across visits, in ms. Each visit measures 19 saves, three reopens and 101 samples per warm query. Planning is the mean time inside both planner calls per save, including requests for additional evidence. Setup and import are excluded. All 32 result digests matched.

| Planner | Save | Planning within save | Reopen | Reopen through sorted page | ID filter | Sorted page |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous hybrid | 13.13 | 8.54 | 391.91 | 410.01 | 4.34 | 11.31 |
| Reuse definitions within one Rust decision | 11.77 | 6.51 | 403.31 | 420.63 | 4.06 | 11.98 |
| Same adapter plus Blood changes | 10.20 | 4.42 | 407.25 | 424.47 | 4.54 | 13.01 |
| Stock Rust | 6.48 | — | 433.42 | 452.33 | 4.40 | 13.33 |

Load ranged from 11.32 to 33.71 on 16 logical CPUs. The previous hybrid ran under the heaviest load in the final round. The new version won six of eight paired saves, seven of eight planning comparisons and three of eight reopens. None of these changes speed up Connect's read path. Treat reopen and query differences as noise.

**Where the time went.** A real edit on this fixture requires three Blood commands. The submit step first determines which records could affect the result. The adapter supplies five matching records and asks again. The head check decides whether the pending edit can be committed. The previous engine spent most of its CPU time on the middle command. It copied the type catalog to inspect the draft, copied schema details to read policy fields, and parsed the prior document twice to check uniqueness. The new path borrows those definitions, limits the draft view to this decision and uses the same uniqueness claims to request and check candidates. The adapter rereads definitions at every new decision, including the head check. [Planning checks](connect-planner.md#passing-definitions-to-a-resident-session) exercise this boundary even if the planner restarts mid-decision.

A [repeatable CPU test](measurements/draft-cpu.csv) builds the packets from the migrated fixture with deterministic IDs, warms the catalog and times 170 edits per visit through the shared library. Across 12 alternating pairs, the median total CPU time for the three requests dropped from **3.82 to 1.53 ms**. The middle command fell from 2.49 to 0.72 ms. All pairs were faster and all replies matched byte for byte. Load was 31.51–32.58. This excludes Rust, storage and generating the requests. The full-save table above includes them.

The [shared history test](measurements/draft-visits.csv) alternates clients on one SQLite database. Every process checks the previous edit, identity, revision and sorted page. At load 32.52–37.38, the first save went from 19.57 to 15.83 ms (17/24 pairs faster). The next 14 saves per visit went from **12.54 to 9.07 ms** (20/24), with CPU time down from 11.91 to 8.67 ms (24/24). Reopen went from 634 to 566 ms. In view of the independent-copy results and the shared storage code, I would budget for similar reopen times with either planner.

To reproduce, stage the previous adapter and library at `e08f21a` and the current pair with `make shared node-hybrid`. For the middle client load the new adapter alongside the old library. See [artifact hashes](measurements/draft-artifacts.csv). All four clients use the same reference helper checkout and vault as below.

```sh
node scripts/bench-pair.mjs --rounds 8 --runs 19 --reopens 3 --query-runs 101 --warmups 16 \
  original:hybrid:OLD cached:hybrid:ADAPTER current:hybrid:NEW rust:rust
node scripts/bench-swap.mjs --vault --backend hybrid --compare-adapters \
  --rounds 24 --writes 15 --queries 11 OLD NEW
python3 -B scripts/bench-plan.py OLD/build/libmdbase.so NEW/build/libmdbase.so
```

## Corrected hybrid on Blood 0.0.28

Earlier hybrid builds below and in the upgrade report included the adapter's ordered JSON feature in the Node facade. This could change key order in documents it created. Both versions here preserve the original facade's serialization. [The corrected adapter](connect-planner.md#connects-node-package-with-blood-planning) matched the Rust client on all 2,303 operations, including the files on disk. Only the planning code differs. Both use Connect's reader, index, change detection and SQLite history.

[Six alternating rounds](measurements/catalog-rounds.csv) used independent copies of the same 10,018-file vault with 4,200 tasks. Each row below shows median times in ms. Per copy we measured 19 title saves, three reopens and 101 runs of each warm query. After the benchmark process was terminated in the last round, I retained only the first five complete rounds and repeated round six in full. All 18 result digests agree. Load ranged from 13.77 to 16.78 on 16 logical CPUs.

| Planner | Save | Planning within save | Reopen | Reopen through sorted page | ID filter | Sorted page |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Blood, full catalog | 11.50 | 7.01 | 358.47 | 372.30 | 4.58 | 12.26 |
| Blood, reuse unchanged catalog | 11.45 | 6.31 | 317.23 | 329.33 | 3.73 | 10.38 |
| Stock Rust | 6.19 | | 367.64 | 405.73 | 4.38 | 12.09 |

Each measured Blood save made one submission and one commit-time decision. Timing includes requests for evidence from Rust, state conversion and the Blood session. Every group of 19 saves used 57 catalog references, no misses and 180,438 request bytes with reuse. The catalog optimization has a modest effect on planning, with little separation on total save time in this run. Reopen and query times varied substantially even with the same storage. The two Blood builds each won three of the six reopen comparisons.

[Another 24 pairs](measurements/catalog-visits.csv) alternated the two Blood versions on **one SQLite history** at load 17.11–19.49. Each visit starts a new process and checks the previous writer's ID, revision and document. First save improved from 19.24 to 17.47 ms (15/24 wins). The next 14 saves per visit went from 12.29 to 11.63 ms (17/24) and their CPU time went from 11.98 to 11.40 ms. Mean time in planning per save fell from 7.93 to 7.25 ms (20/24). Reopen went from 661 to 630 ms (13/24) while CPU time rose from 428 to 437 ms. There is no convincing reopen win here. This test has different history and process lifetimes from the first table.

Both builds used Blood 0.0.28. `full` used `5db10c8` with the JSON isolation fix from `688e232` in `scripts/stage-planner`. `compact` used `688e232`. Use the same benchmark scripts from `688e232` in both trees, with separate builds of `make all shared node-hybrid`. The current folder also needs `make node-oracle` and the Node client from `scripts/package-tests --compare --backend hybrid-control --filter '^basics$'`.

```sh
node scripts/bench-pair.mjs --rounds 6 --runs 19 --reopens 3 --query-runs 101 --warmups 16 \
  full:hybrid:../full compact:hybrid rust:rust
node scripts/bench-swap.mjs --vault --backend hybrid --compare-adapters \
  --rounds 24 --writes 15 --queries 11 ../full .
```

## Reading the folder on startup

The read index in the next section is built after opening. Here we measure the earlier file observation and identity work separately. All probes used Blood 0.0.28 on Linux, a persistent 10,000-note task folder on tmpfs or ext4, an untimed warmup pair followed by alternating visits and three title changes per visit. [The raw samples](measurements/opening-visits.csv) include CPU time across all threads, process size, worker count, the first sorted page, saves and the SHA-256 of each executable. Load is the one-minute system average on 16 logical CPUs. Times below are medians in ms.

First, `1fbcd2e` classifies every entry once while building a history and reserves space in the observation tables for large directories. Comparing one reader with the previous one-reader index build, reopen CPU time improved from 299 to 288 ms in median, winning 9 of 12 pairs. Elapsed time moved from 471 to 341 ms under load 24.56–28.48. The difference in CPU time is a better guide to the work saved than the large change in elapsed time.

Next we tried overlapping the initial file reads. Small groups of 128 names lost to the original serial reader. Four readers took 340 ms against 304 ms and two took 323 ms against 310 ms. Larger groups made the four-reader option useful on a quieter machine. For these trials we held the worker budget for sorting and saving fixed on both sides. Only opening changed.

| Trial | Load | Reopen | CPU for reopen | Through page | Faster opens | Faster trips through page |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Two workers | 21.81–22.69 | 322 → 327 | 283 → 308 | 453 → 442 | 4/12 | 5/12 |
| Two workers | 13.66–15.37 | 279 → 264 | 266 → 273 | 381 → 383 | 6/12 | 4/12 |
| Four workers | 22.92–23.44 | 325 → 304 | 284 → 305 | 449 → 428 | 7/12 | 5/12 |
| Four workers | 14.15–15.01 | 201 → 179 | 200 → 218 | 274 → 248 | 10/12 | 10/12 |
| Four workers, final build | 13.81–17.80 | 309 → 319 | 286 → 305 | 466 → 443 | 5/16 | 10/16 |
| Four workers, final build, ext4 | 11.33–13.19 | 168 → 142 | 156 → 167 | 221 → 194 | 14/16 | 13/16 |
| Four workers, final build, tmpfs | 10.82–11.15 | 189 → 162 | 187 → 200 | 254 → 226 | 14/16 | 14/16 |

The last two comparisons ran back to back at lower load. `disk-4` used ext4 on NVMe. `quiet-4` and all preceding trials used tmpfs. These are process reopens with a warm filesystem cache. The host never dropped the machine's disk cache. Compare each row internally, since other system load and CPU scheduling change between runs.

The default and two-worker configurations open serially. The four-worker configuration is opt-in and trades extra CPU for a chance to reduce latency. Measure it on the intended storage. The `wide` and `relaxed` samples include the experimental two-reader branch. `finalopen` removed it. The baseline `once` executable has symbols for CPU sampling. The trial builds use the ordinary release target.

On Linux the reader can buffer 1,024 small files at a time from a directory with at least 512 entries. A pinned descriptor, bounded read and post-read name check apply to each file. The caller processes results in the original sorted order and owns SQLite and admission. It takes the ordinary path for a file over 4 KiB, near the folder budget, on recovery and for incremental scans. [Overlapping-reader tests](../test/test_parallel_reads.py) stop actual reads before the name check. They exercise a rewrite with the same length and timestamp, replacement, growth, deletion and symlink substitution on open and on save. [Mixed-directory tests](../test/test_parallel_index.py) cover invalid UTF-8, oversized notes, skipped names and both sides of the 4 KiB limit.

```sh
python3 -B scripts/bench-guard.py /path/to/1fbcd2e/mdbase-local build/mdbase-local \
  --baseline-threads 4 --threads 4 --rounds 16 --writes 3
# Set MDBASE_TEST_DIR to choose another filesystem.
make library-read-races
```

## First sorted page

A CPU profile of the standalone Blood process found 1,156 of the 1,989 samples in the first index build under the YAML parser. Those samples came from 11 runs on the migrated fixture. In particular, resizing field arrays and finding field separators cost more than converting scalar values. The parser now sizes the root object from unindented lines. It can skip the state machine for a simple separator and uses the same scalar resolver. The index uses its normalized path map to detect when it can skip a separate sort for collisions.

[These 72 measured visits](measurements/index-visits.csv) compare `002459c` with the revised reader, then use the same revised executable with one, two and four workers. All use Blood 0.0.28 with native symbols, cached files on tmpfs and 16 logical CPUs. The order switches in each of twelve pairs after a warmup pair. Each visit opens the same 10,018-file collection as the previous writer, reads one task, checks the first 25 open tasks sorted by title and path, then makes three protected title edits. The driver checks file bytes against the revision, stable IDs and identical ordered page results. Each pair uses the same history, so the previous edit determines the title on the next visit.

Numbers are medians in milliseconds. “After open” includes the point read, its revision check and the sorted page. “From start” also includes process launch and reopening. CPU is process-wide, including workers. Each win count is out of twelve pairs.

| Comparison | Load | After open | CPU after open | From start | Faster after open / from start |
| --- | --- | ---: | ---: | ---: | ---: |
| Previous → revised, serial | 18.75–20.59 | 180.2 → 145.4 | 179.0 → 143.7 | 439.3 → 397.5 | 11 / 8 |
| One → two workers | 18.38–18.94 | 152.1 → 101.6 | 147.3 → 161.6 | 428.1 → 379.7 | 9 / 8 |
| One → four workers | 17.71–19.21 | 140.0 → 86.6 | 138.3 → 176.5 | 394.1 → 363.8 | 12 / 9 |

The serial change saved 12.4 MiB of peak resident memory. Four workers added 4.2 MiB over the revised serial process and cost 38 ms of extra CPU after opening. Different rows ran under different load. Compare within each row.

On Linux, `BLOOD_THREADS=2` or `4` opts into parsing independent ranges when the host first needs the full read index. At least 1,024 records are needed for two ranges and 2,048 for four. The first range also owns the path index. After joining, the host adds identities and uniqueness entries in the original order. A direct point read or selective cold equality lookup can still avoid constructing the index. SDK calls that first load type information use the same index builder. All read paths use the admitted snapshot. No parsed state is trusted across opens.

```sh
python3 -B scripts/bench-guard.py "$old" "$new" --threads 1 --rounds 12 --writes 3
for width in 2 4; do
  python3 -B scripts/bench-guard.py "$new" "$new" --threads "$width" --rounds 12 --writes 3
done
```

## Concurrent checks before a save

The standalone Linux folder host checks files one at a time by default. Set `BLOOD_THREADS=2` or `BLOOD_THREADS=4` before starting it to give the check more readers. This setting affects the final full-folder check after journal publication and [building the read index](#first-sorted-page). It keeps the outside-edit protection in place. The `targets` option skips some checks and has different semantics.

[Three runs on the same 10,018-file fixture](measurements/guard-visits.csv) used Blood 0.0.28. Each run alternated configurations on one history for twelve pairs after a warmup pair. The control run compares `f5c1a26` with the revised build at one reader. The other two runs compare the **same executable** at different reader counts. Each visit starts a process, reopens the folder, reads a task, checks a sorted page, then makes seven guarded title edits. The driver verifies identity, revision against the saved Markdown and title across process boundaries. Times below are medians in milliseconds. Each repeat sample is the median of writes two through seven.

| Control → comparison | Load | Reopen | First save | Repeat save | Repeat CPU | Faster first / repeat |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Previous → revised, serial | 9.41–10.07 | 171 → 172 | 57.3 → 57.2 | 59.0 → 59.7 | 58.8 → 59.4 | 5 / 6 |
| One → two readers | 9.78–10.12 | 186 → 178 | 58.7 → 48.6 | 59.9 → 45.7 | 59.6 → 63.7 | 12 / 12 |
| One → four readers | 9.06–9.81 | 167 → 166 | 55.4 → 37.2 | 56.2 → 37.0 | 56.1 → 60.2 | 12 / 12 |

Four readers saved about 19 ms per repeat on this machine. Total process CPU across all threads rose by about 4 ms and median peak resident memory rose by 408 KiB. Linux reported five threads after the first save, including the main thread. Opening a folder still runs serially. The individual visits used warm filesystem caches and a temporary in-memory filesystem. Disk latency, directory layout and CPU contention can change the result. Compare within rows.

A directory with at least 512 entries can supply groups of up to 4,096 files. Each reader uses its own scratch space with a borrowed root descriptor and read-only prior snapshot. Fewer than 64 files in a group use a serial read. Groups below 1,024 files use at most two readers. The host joins the readers before verifying the directory again. It reports conflicts in listing order. As with a serial check, an uncooperative writer can race a file that has already been checked.

The Linux tests pause simultaneous reads after fetching the bytes and before verifying the names. They check unchanged files, an equal-size rewrite with the original mtime, growth, replacement with identical bytes, unlink and redirection to a symlink at both widths. Three more rewrites exercise the second group with four, two and one remaining readers. The tests reopen after each attempt and check both the outside change and whether the staged operation took effect.

```sh
make native-library library-read-races
for readers in 2 4
do
  python3 -B scripts/bench-guard.py build/mdbase-local build/mdbase-local \
    --threads "$readers" --rounds 12 --writes 7
done
```

## Reopening a protected folder

A Linux CPU profile pointed to two costs that a read can avoid. The host was reading SQLite metadata for a second time and building another table to match the same records. The query index was constructing editing information such as indentation, comments and key spelling for every field.

The host now reads the previous identities and their cache timestamps together. It passes the observed times directly into the engine. On a fresh open with a complete set of matching record and resource paths, it uses the differences found during rebinding to refresh the cache and announce changes. Moved records, holds and changed membership still go through the full reconciliation path. Both paths read the files and compare byte revisions. The index retains the original source and constructs an editable layout on demand. The write admission limits still use the full parser.

[All 84 measured visits](measurements/reopen-visits.csv) compare `df887fd` and `f5c1a26` on Blood 0.0.28. Each visit opened a new standalone process on the same 10,018-file folder within its run, read a task, looked up its ID, read the first 25 sorted open tasks, then ran warm queries and changed the title five times. The two executables traded places every round. Each checked the previous writer's identity, revision and title, the saved Markdown and the query results. In the outside-edit runs another task's body changed before each visit with the same size, inode and mtime. Each client verified that the change was present and survived the saves. Durations are median milliseconds. The last column counts paired wins for the revised implementation.

| Run | Measurement | Earlier | Revised | Faster |
|---|---|---:|---:|---:|
| Outside edit | Reopen | 253.00 | 215.47 | 11/12 |
| | Through first sorted page | 412.34 | 343.93 | 11/12 |
| | CPU after open through page | 149.15 | 131.70 | 12/12 |
| | First save | 58.93 | 62.71 | 2/12 |
| | Repeat save | 58.70 | 58.24 | 6/12 |
| Unchanged | Reopen | 431.86 | 396.96 | 10/12 |
| | Through first sorted page | 700.43 | 623.56 | 11/12 |
| | CPU after open through page | 248.98 | 197.81 | 11/12 |
| | First save | 81.95 | 85.48 | 6/12 |
| | Repeat save | 86.42 | 84.96 | 7/12 |
| Outside edit, repeat | Reopen | 404.10 | 339.01 | 18/18 |
| | Through first sorted page | 622.23 | 520.56 | 18/18 |
| | CPU after open through page | 219.09 | 185.91 | 18/18 |
| | First save | 83.97 | 77.80 | 12/18 |
| | Repeat save | 78.78 | 77.39 | 12/18 |

One-minute load on the shared 16-CPU machine ranged from 14.66–17.61, 13.27–17.19 and 13.90–15.74 in run order. All three used tmpfs. Compare clients within a run. The first run's slower initial save prompted the repeat. Save times moved both ways. Reopen was faster in 39 of 42 pairs, time through the first page in 40 and CPU after open through that page in 41.

Run `node scripts/bench-swap.mjs --vault --standalone-cpu --rounds 12 --writes 5 --queries 21 --outside OLD NEW` with each checkout's `build/mdbase-local` and `lib` present. Omit `--outside` for a stable folder. The repeat used 18 rounds and 11 warm queries. The [large-folder check](../test/native-library.mjs) combines restored timestamps, byte-identical replacements, missing or inconsistent cache rows, alias changes and a definition edit. It verifies the change feed, rename, removal and recovery of the accepted view after a later invalid definition.

## Checking a whole folder with fewer path lookups

On Linux the standalone host opens each file relative to its root directory descriptor, checks the open descriptor before reading and checks the name against the still-open descriptor afterward. The closing `statx` verifies the device, inode, size, change and modification times and supplies the birth time for identity recovery. Saves still walk the names and compare every source byte, including at matching timestamps. Reopen uses the same reader for ordinary notes up to 1 MiB. Larger files still go through the existing admission rules. This change applies to `mdbase-local` and the native SQLite library and stdio host.

A [test barrier](../test/test_host_read.py) paused the production executable after it read a second note and before it checked that name. Same-length rewrites, growth, identical replacements, removal and symlinks all gave a conflict on open and during journal publication. All ten cases preserved the intervening edit and left the proposed file absent after reopening. This still cannot detect every race after the last check.

[All 128 measured visits](measurements/descriptor-visits.csv) alternate the executable from `83298ca` with the new reader on one history per run. Each opens a fresh process on 10,000 notes and 18 definitions, checks the previous revision and query results, then saves five times, alternating two titles. The table gives medians in ms and the number of pairs where the new reader was faster. Repeat save is the median of the four subsequent edits per visit. CPU is time running the standalone process, excluding the waiting Node client.

| Run | Metric | Previous | New | Faster |
|---|---|---:|---:|---:|
| Disk pilot | First save | 119.62 | 99.10 | 14/16 |
| Disk pilot | Repeat save | 118.35 | 97.74 | 16/16 |
| Disk pilot | Reopen | 393.75 | 357.31 | 10/16 |
| Busy disk | First save | 751.05 | 736.42 | 15/24 |
| Busy disk | Repeat save | 795.22 | 814.18 | 11/24 |
| Busy disk | First save CPU | 100.66 | 81.57 | 23/24 |
| Busy disk | Repeat save CPU | 98.56 | 81.93 | 23/24 |
| Busy disk | Reopen | 484.35 | 471.09 | 15/24 |
| Busy disk | Reopen CPU | 340.19 | 296.79 | 19/24 |
| tmpfs | First save | 98.34 | 78.66 | 24/24 |
| tmpfs | Repeat save | 94.80 | 74.62 | 24/24 |
| tmpfs | Reopen | 408.38 | 380.76 | 19/24 |

The pilot used the same checks with a tuple result before refactoring the file reader to return `HostBlock`. Loads were 12.86–14.33 for the pilot, 13.52–16.05 for the longer disk run and 13.82–18.14 on tmpfs. The two 24-pair runs use identical binaries. Under high shared disk contention most of the save was spent off CPU and repeated saves got slower in wall time. The tmpfs run isolates the change from disk flush latency. It tells us nothing about durability. On the busy disk the warm lookup went from 0.47 to 0.47 ms and the sorted page from 1.25 to 1.29 ms.

For two folders with `make native-library` builds, use an empty scratch directory on the filesystem to be measured.

```sh
MDBASE_TEST_DIR="$PWD/build" node --no-warnings scripts/bench-swap.mjs \
  --backend standalone --vault --standalone-cpu --writes 5 --rounds 24 --queries 17 ../before .
make library-read-races
```

## All folder changes together

I repeated the original comparison on 0.0.26 using the completed host changes through `d7f0a93`. Both sides used the same benchmark scripts from `4351dcf`. The [round data](measurements/README.md) includes the load samples and per-operation timings. Each of the four rounds reversed the previous order. Each host had a fresh process and folder, seven saves, three reopens, 16 warmups and 101 measured requests per query. The table gives the median of the round medians in ms. The last row is the independent Rust control.

| Host | Code | Save | Reopen | Through first page | Lookup | Sorted page | Load |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node native | Before | 133.50 | 875.28 | 1063.91 | 0.34 | 1.28 | 13.5–26.4 |
| Node native | After | 74.97 | 710.37 | 939.02 | 0.36 | 1.54 | 12.3–26.2 |
| Node Wasm | Before | 103.27 | 899.48 | 1524.11 | 0.24 | 1.06 | 9.4–26.4 |
| Node Wasm | After | 60.12 | 833.43 | 1875.10 | 0.23 | 1.13 | 9.4–26.8 |
| Standalone | Before | 84.65 | 467.22 | 655.11 | 0.20 | 0.85 | 10.2–24.6 |
| Standalone | After | 84.31 | 333.94 | 542.06 | 0.24 | 1.06 | 10.7–24.0 |
| Blood planner with Rust storage | Before | 20.38 | 341.44 | 355.56 | 4.03 | 11.26 | 11.0–23.5 |
| Blood planner with Rust storage | After | 14.60 | 333.43 | 348.16 | 4.52 | 13.17 | 11.3–23.1 |
| Stock Rust | — | 5.71 | 355.55 | 369.92 | 3.29 | 10.58 | 11.6–21.1 |

Saves improved in all four pairs for both Node hosts, with a typical within-pair drop of 43% for native and 44% for Wasm. Native reopened sooner in four rounds and Wasm in three. The time from reopen through one lookup fell from 1,057 to 726 ms for native and from 1,499 to 852 ms for Wasm. The standalone open improved in all four rounds. Its saves split two and two, and the medians were close.

Using the revised planner with Rust storage took 14.60 ms per save. The two planner calls, including conversion and storage callbacks, accounted for 8.10 ms, down from 16.93 ms. This combination took about 2.6 times as long as stock Rust for a save. Reopens were close. Both use Rust for folder storage and queries. The small reopen lead here disappeared in other runs.

The Wasm first sorted page is the exception. This is where the revised host finally builds the full index. The median across four rounds went from 1,524 to 1,875 ms. The revised host was faster in two of the four. The last round alone ranged from 861 to 2,975 ms in three consecutive opens of the revised build. The warm query medians also varied. The final comparison uses adjacent visits to one folder.

### Consecutive opens of a single history

Use two builds of the same host on different visits to one disposable folder. Each visit starts a new process. It must read the last writer's updated title, path, ID and exact revision on disk before saving another edit. Twelve pairs after warmup reverse order each time. The path, title and all untouched revisions must agree on the first sorted page. The table gives the median in each client and the median of the differences within pairs. Each warm query uses 25 calls after four warmups. A negative difference means less elapsed time with the folder changes. [Visit data](measurements/host-visits.csv) also shows the first read and the first lookup separately.

| Host | Request | Before | After | Paired difference | Faster after |
| --- | --- | ---: | ---: | ---: | ---: |
| Node native | save | 137.62 | 71.67 | -61.168 | 12/12 |
| Node native | reopen | 908.72 | 608.94 | -291.590 | 12/12 |
| Node native | through page | 1150.80 | 852.98 | -283.939 | 12/12 |
| Node native | lookup | 0.65 | 0.68 | 0.035 | 5/12 |
| Node native | sorted page | 1.29 | 1.30 | 0.111 | 5/12 |
| Node Wasm | save | 163.07 | 90.98 | -68.399 | 12/12 |
| Node Wasm | reopen | 1152.78 | 871.56 | -290.870 | 12/12 |
| Node Wasm | through page | 2072.98 | 1773.32 | -235.253 | 10/12 |
| Node Wasm | lookup | 0.55 | 0.65 | 0.025 | 6/12 |
| Node Wasm | sorted page | 1.41 | 1.45 | 0.004 | 6/12 |
| Standalone | save | 105.39 | 98.15 | -7.057 | 8/12 |
| Standalone | reopen | 580.13 | 393.24 | -213.650 | 12/12 |
| Standalone | through page | 797.79 | 618.20 | -216.032 | 12/12 |
| Standalone | lookup | 0.51 | 0.57 | 0.034 | 3/12 |
| Standalone | sorted page | 1.25 | 1.44 | 0.101 | 3/12 |

The one-minute load ranged from 17.4 to 19.4 for Node native, 18.1 to 19.8 for Node Wasm and 15.6 to 16.8 for standalone.

The slow first sorted page in the shorter Wasm comparison did not persist. With adjacent visits the revised host reached that page sooner in 10 of 12 pairs and the first lookup sooner in all 12. Time through the first lookup fell from 2,044 to 894 ms. Building the full index then cost almost another second. Neither set of tests shows an improvement to the cost of the warm sorted query itself. Its median paired difference was 0.004 ms on these visits.

The two Node hosts saved sooner in every pair. Standalone Blood gained more on reopen than on a protected save. The standalone warm lookup and sorted page were slower in 9 of 12 pairs, by 0.034 and 0.101 ms at the median. Both kinds of query ran in well under 2 ms at the median. I would choose the Rust storage option for a write-heavy workload. For an interactive reader it is worth timing a whole session, including the number of queries between opens.

The [compiler comparison](compiler-upgrade.md) keeps the revised folder code on both sides. Its Rust control was also remeasured. Compare the arms within a run, since other work on this 16-thread machine affects both disk and CPU time.

### Wasm memory on first sort

This follow-up changed only the JavaScript memory reservation. Both sides used the same Wasm binary within each pair. The table above and the compiler comparison keep the original setting throughout. The change below is separate.

On one 10,000-note history with 0.0.26, the revised folder host started with 62.75 MiB of linear memory. A direct read and the first lookup stayed within that budget. The first sorted page brought it to 90.44 MiB, the next lookup to 92.38 MiB. The folder session retains both history and the read index. Letting V8 see the expected total at open avoided much of the cost of growing the heap during the first sort.

I repeated the same alternating visits with the previous reservation of 6 KiB per file and a new setting of 10 KiB for folder sessions. Both add 4 MiB, start at 2,048 files, stop at 320 MiB and can fall back to normal growth. A small collection, a plain snapshot or a client using the raw ABI gets no extra reservation. A large folder that only does direct reads can now keep a larger linear memory until its worker exits.

| Blood | Load | Time through first page at 6 KiB | At 10 KiB | Faster with 10 KiB | Reopen | Save |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.0.26 | 9.8–10.8 | 1,016.45 | 789.91 | 12/12 | 512.07 → 507.35 | 68.42 → 67.10 |
| 0.0.28 | 10.4–11.4 | 976.59 | 738.86 | 12/12 | 487.84 → 476.72 | 69.53 → 64.97 |

Times are milliseconds. [All 48 visits](measurements/wasm-reserve.csv) exclude warmups. An interrupted run on 0.0.28 was discarded and restarted. To repeat, run the same-folder command below for Wasm with the same build in two directories. In one copy of `lib/session.mjs` omit the third argument of `reserveSessionPages`. Keep the other copy unchanged.

## Earlier paired runs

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

For the comparison of all changes together, put the baseline and revised builds in `../before` and `../after`, then run this from the checkout with the Rust control.

```sh
node scripts/bench-pair.mjs --rounds 4 --runs 7 --reopens 3 --warmups 16 --query-runs 101 \
  native-old:native:../before native:native:../after wasm:wasm:../after wasm-old:wasm:../before \
  direct-old:standalone:../before direct:standalone:../after \
  storage:hybrid:../after original:hybrid:../before rust:rust
```

For the single-history comparison, use the revised 0.0.26 client to generate the fixture. Run from the revised checkout with `scripts/bench-swap.mjs` and `scripts/folder-fixture.mjs`.

```sh
for host in wasm native standalone
do
  node scripts/bench-swap.mjs --rounds 12 --backend "$host" --queries 25 \
    --vault ../before .
done
```

For two builds use `label:backend:root` arguments. Give both roots the same `scripts/bench-local.mjs` and `scripts/folder-fixture.mjs`, matching `lib`, `build` and `package.json` from each build, and access to the same fixture and reference. For the original hybrid use the same `hybrid.node` beside that build's `libmdbase.so`. Per-sample output includes raw durations and load, a result fingerprint and planner counts. The summaries include pooled medians as a check on the round medians.

If an interruption leaves partial JSONL, run the same command with `--resume build/folder-runs.jsonl` and redirect to a **new** file. The harness checks the settings and artifact fingerprints, reuses only completed rounds in order and repeats the interrupted round from its first backend. Keep the source collection and machine unchanged. The result proof covers the exercised operations, so it cannot detect edits to unrelated fixture files.
