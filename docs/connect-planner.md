# Running Connect with the Blood planner

The [experimental Rust adapter](../bindings/connect-planner/src/lib.rs) implements Connect’s `Planner` trait. Connect retains its device, queue, store, client API and entry verifier. Blood decides what a mutation does to the collection. The integration uses test fixtures and a local fake log. No production account or network service is involved.

This differs from [standalone peers](replica.md), where Blood owns the queue and replay as well. The portable archive and exchange format belong to that separate experiment.

Core semantics 1.4 includes links declared below a top-level field. The [engine](../src/links.blood) keeps the selector for reporting and the concrete pointer for each matched occurrence. A path such as `cards[].record` can select several links. The planner changes only the selected strings. If two selectors address the same string, the first matching declaration wins. A list at the top level retains its original field name and issue location. Deeper issues report the exact item, such as `/cards/1/record`.

The private planner protocol is now `mdbase-blood/plan/2`. The adapter refuses other Core versions and the worker refuses requests from the previous adapter. Rebuild the adapter and engine together. The SDK handshake and the helper ABI are separate version numbers.

## Reproduce the experiment

Start with the compiler and [build prerequisites](../README.md#try-it). Set `CONNECT` to a Git checkout containing `70fda8eee7410ae80b5790860febbe2b2e58edc8`. The default is `../mdbase-connect`. Run these targets one at a time from the project root.

```sh
make all
make replica-oracle
make replica-bridge
make connect-parity
```

The scripts extract the pinned source below `.reference` and use `rcargo` when present, otherwise Cargo. Each test executable stays in `build`. The default native and WASM builds have no Rust dependency.

[The driver](../scripts/replica-bridge.rs) installs a planner for each device through Connect’s ordinary constructor. Runs with just one backend use it for every device. The mixed-device tests assign three distinct backends to the three device slots. Rust, native Blood in a child process, Blood embedded in Rust, and WASM give 24 ordered assignments. Two-device cases use the first two slots. Each observation is compared with the original Rust replica, including the final state on each device. You can also request one assignment or a separate audit.

```sh
node scripts/replica-bridge.mjs wasm,embedded,rust
node scripts/replica-bridge.mjs native --audit
```

The audit asks for a second plan over the complete view, checks the typed decisions agree, then compares every accepted `Planned` with Rust. For a refusal the device experiment compares all fields except message strings. It returns the Blood decision to Connect in every case.

## Check independent inputs

```sh
make oracle
make history-bridge
make typed-plans
make planner-boundaries
make planner-catalog
make planner-tests
make upstream-planner
```

[Typed histories](../scripts/typed-plans.mjs) generate edits and expected observations with the existing differential suites. The [driver](../scripts/history-bridge.rs) supplies each edit as a typed `Mutation`. It installs Blood’s effects in a Rust `MemState` before asking for the next plan, with retained bodies available through `StateView`. Each decision must agree on the complete and targeted views. The driver reports exact matches separately from matches that allow different diagnostic prose. Logs and differences include full test documents. Use synthetic data only.

[Boundary cases](../scripts/planner-boundaries.mjs) submit independent mutations at all three stages. They retain map insertion order, compare rejection precedence within batches, and exercise stale identities, unknown paths, overlapping Unicode body edits, task lifecycles, links with shadowed names and nested lists at the writer limits. The fixture uses `JSON.rawJSON` to send exact 64-bit counters and numeric lexemes. The low-level adapter does not prevalidate the request in Rust. The pinned Core supplies the independent reference answer once Blood has responded.

[Catalog reuse](../scripts/planner-catalog.mjs) edits the same note while its field changes from string to integer and back. It checks each decision against Rust. A test worker also drops its session between calls, runs without acknowledging this extension, and returns an incorrect catalog identifier. The first two cases must recover. A mismatched reply must stop the planner. A second replay adds a YAML comment long enough to activate the protocol in the standard boundary corpus. Each backend used 9,921 references with no misses and matched all 8,058 decisions including messages. A separate test forces a miss. Nine more decisions alternate between reporting and rejecting duplicate titles. The worker drops its catalog between the initial request and the response with the matching records. All nine decisions, including both rejections, must still agree with a full view and with Rust.

[Upstream assertions](../scripts/build-planner-tests) compile the Core integration modules that call the public planner and the replica unit tests from the pinned commit. This uses a dispatch hook at the entry of `mdbn_core::plan` in a disposable extraction. The hook runs before Core request validation. A Rust baseline identifies which replica tests actually enter the planner. [The runner](../scripts/test-upstream.mjs) checks each test name and counts submissions, head replays and recoveries independently. One thread handles one test at a time. Detailed logs live in `build/up-*.log`.

## Passing definitions to a resident session

The adapter reads every resource the current plan needs from the supplied `StateView`, including pending changes. On the first call the worker may acknowledge the ordered definitions with a `catalog_tag`. For the next call the adapter compares every name and byte in order. If all match it sends the tag as `catalog_ref` and omits the repeated definitions. Records, tombstones, settings, ownership and all other evidence still come from the new view. A catalog reference never stands in for a storage read on the next decision.

One planner decision can take several requests. While the same `StateView` is frozen, the adapter keeps that observation's definition strings across requests for candidate records, referrers or a lost catalog. A switch from a focused view to a full view rereads them. The next submit, head or recovery call starts fresh. `make planner-cost` counts resource reads as well as record reads. In its two-definition fixture a focused edit reads exactly two definitions even if the worker asks for extra evidence.

Each worker retains at most one such set of definitions. This protocol is enabled for 1 KiB to 4 MiB of names and content with at most 2,048 entries. Schema and configuration edits always send the complete definitions. The adapter and the Blood session both reject a record that overlaps a cached resource. A session missing the requested catalog returns `need: "catalog"` before planning. The adapter resends the full input. An older worker can ignore the extension and continue receiving everything.

## What matched

All figures below use the pinned Connect revision on Linux x86-64. The first two rows use Blood 0.0.28. The remaining rows were first measured on 0.0.26. The comparisons cover overlapping sets of fixtures.

| Check | Native subprocess | Embedded | WASM |
| --- | --- | --- | --- |
| Typed decisions in 11,226 histories, including diagnostic wording | 20,663 / 20,663 | 20,663 / 20,663 | 20,663 / 20,663 |
| Generated boundary decisions, including diagnostic wording | 8,058 / 8,058 | 8,058 / 8,058 | 8,058 / 8,058 |
| Core integration tests in eight modules | 151 / 151 | 151 / 151 | 151 / 151 |
| Replica tests which call the planner | 464 / 464 | 464 / 464 | 464 / 464 |
| Original record preserved after an injected pre-commit read failure | 11 / 11 | 11 / 11 | 11 / 11 |

The typed replay included 4,528 submissions, 8,308 decisions at the head of the log and 7,827 recovery calls. The 3,737 rejections count toward both comparisons. The structured comparison checks diagnostic order, locations, tiers, severity, the operation index and typed detail values. The second comparison also requires every message to match. Final observations matched for every history.

Previously 18,668 of these history decisions and 7,694 of the first 8,004 boundary cases matched including wording. For example, a field conflict now names the field while keeping the conflicting identity in structured details. Multi-document configuration failures include the marker position. Exact wording is a regression check against this pinned revision. Applications should branch on the code, reason and typed details. Compact history receipts retain only codes. Set `MDBASE_PLAN_MESSAGES` to a private output path to inspect a mismatch on synthetic data. This trace can include record contents.

The boundary run covered 4,454 rejections and 3,604 accepted plans. It includes 54 new cases covering JSON Pointer tokens such as `01`, an object property distinct from the array index `1`. The extra storage role check blocked 54 of these proposals. It does not change the raw decision or affect the comparison. They include deliberately misclassified inputs. This exercise makes no claim about which operations an application or service would admit.

Of the Core tests, 120 actually invoked the planner, making 18,306 calls per backend. All 1,527 replica tests passed with the original Rust planner. The 464 which called it made 27,929 calls per backend. The checks matched the number of submissions, head calls and recoveries **within each test**. The same pre-commit fault experiment also passed against Rust at all ten reads before its pending commit.

The [additional fault test](../scripts/replica-faults.rs) blocks pending publication to find the actual boundary. It then reruns a deletion with each earlier store read failing in turn. Each time it requires the submission to fail, the queue to stay empty and the original document to remain present both in the store and on disk after settling. A transient missing row in a later lookup of a known holder used to stop the adapter. It now re-reads that ID once within the frozen view. Connect retains the original store error and refuses the entire submission. A persistently missing owner still fails the host call. Reads after publication can fail while the deletion is already durable. This test makes no rollback claim for those failures.

The device exercise compared 2,192 observations over 290 scenarios per run. All three single-engine runs and all 24 mixed assignments converged. In 15 reference-edit scenarios the fixture reopens a device’s own store and queue with another planner in the assignment. That made 41 changes per mixed assignment. The two loss schedules both confirm an append at the fake service and drop the reply. One immediately disconnects so a restart must preserve the pending request. The other still receives log notifications and can confirm the request before restarting.

Separate audits on each target compared 3,381 accepted plans and 87 refusals. Those plans included 4,626 effects and 60 recorded conflicts. All comparisons use a fake log and synthetic documents.

## Connect’s Node package with Blood planning

For a disposable collection with the **existing Connect state directory**, build the two variants at the pinned Connect commit. Use Node 22, Rust, a C compiler, and a sibling `mdbase-connect` checkout or set `CONNECT`. The command stages a copy of the official TypeScript client. It leaves the checkout untouched.

```sh
make setup
make node-oracle node-hybrid hybrid-switch
MDBASE_NATIVE="$PWD/build/hybrid.node" node --input-type=module <<'JS'
import {Collection} from './.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js';
import {mkdtemp,rm} from 'node:fs/promises';
const root = await mkdtemp('build/hybrid-example-');
try {
  const col = await Collection.init(root, {timezone: 'UTC'});
  try {
    const a = await col.create({path: 'Walk.md', body: 'Walk to the pass.\n'});
    console.log((await col.rename(a, 'Pass.md', {ifRevision: a.revision})).path);
  } finally { await col.close(); }
} finally { await rm(root, {recursive: true}); }
JS
```

Keep `build/libmdbase.so` beside `build/hybrid.node`. The original addon is `.reference/node/rust.node`. Use separate processes when comparing libraries. The client's native loader tries other candidates when an addon fails to load. Use `make hybrid-parity` for positive evidence of dispatch. This integration is separate from `build/mdbase-blood.node`, which owns a different folder database.

In the [hybrid driver](../scripts/node-planner.rs) each collection thread owns one session. The default always uses embedded Blood. Set `MDBASE_PLANNER_LOG` to a trusted path for a tab-separated timings file written at thread teardown. Only with that setting does `MDBASE_PLANNER_TARGET=rust` select a Rust control. No user-supplied process runs. A session or protocol failure unwinds the current job and drops the handle. The [worker boundary](../scripts/node-worker.rs) returns `planner_unavailable`. Other queued calls see `closed`. There is no fallback planner. **Reopen and check the document before retrying.** A submitted edit may still complete during recovery.

[The switch test](../scripts/switch-hybrid.mjs) starts once with each client. It exercises 12 opens, ten changes of engine, four process deaths immediately after successful writes, atomic refusal, stale guards, preserved IDs and revisions, cursor reset, a rename with both link syntaxes, and an outside-edit hold resolved on the next engine. On Linux a [test-only library](../test/hybrid-interrupt.c) also forces a failure on open and three faults at each of submission and commit (refusal, inconsistent reply length and SIGKILL). Both stock Rust and the hybrid recover all seven cases. The original title survives a submission failure. After a commit-time failure the accepted title survives and a stale retry is rejected. The test checks subsequent writes and that no holds or pending work remain.

`make node-oracle node-hybrid hybrid-links` exercises [link-sensitive edits](../scripts/switch-links.mjs) on Connect’s actual SQLite store through the Node API and SDK over stdio. Each step starts a new process. Before a step under Blood, stock Rust takes the same step on a copy of the closed folder and store. There are 16 steps with stock alone and 48 each with the Rust control and the alternating planners. This includes two process exits without closing the collection, a refused batch, a saved document restored after a rename, 83 links rewritten by the first moves, and retries under a different host. The attachment moves use a descriptor, since an unenrolled local host refuses attachment uploads. The test checks paths, IDs and document bytes. It does not exchange file contents or contact a service.

With the preceding Blood library, the 48 steps had 354 differences from the stock copies. With [Connect spelling](files.md#link-spelling-on-moves), all three runs had zero. This includes matching Connect’s undesirable behavior when a leading nonbreaking space in a filename disappears on wiki lookup, or a neighboring name shadows a root note.

`make node-oracle node-hybrid hybrid-parity` builds the original and instrumented Node addons in disposable extractions and exercises the public `Collection` API. This checks the real folder, index, planner calls, changes and SQLite history. The runner also uses [optional application declarations](verification.md#local-application-rehearsal) from `build/apps/*.json` when present. Each side gets an independent folder. The comparison normalizes generated identifiers, cursors and conflict filenames. It compares each public result and every visible file digest after **each** operation. No exceptions are made for the hybrid.

On Linux x86-64 the instrumented addon matched 2,303 / 2,303 operations including 578 rejections and 179 application operations. The trace recorded 595 submissions and 456 head plans in Blood. All 35 package tests passed with a further 28 submissions and 25 head calls. In particular both versions accepted the outside edit after the Reader schema was repaired. The [standalone Blood folder](library.md) has a different policy for that case.

A control switches only the instrumented addon's planner back to Rust. This caught an integration bug on the first run. Cargo enabled the adapter's ordered JSON maps in the Node facade too. It changed frontmatter order and therefore document revisions on creation. A single difference can affect all subsequent snapshots. The first hybrid comparison reported 1,831 differences. The Rust control reproduced all 110 differences in a focused 118-operation subset. The [build hook](../scripts/stage-planner) now gives the adapter a separate copy of the same `serde_json` source verified against Connect's lockfile. The original dependencies retain their features. The control matched 118 / 118 operations after this change. The crate archive is read from Cargo's cache or downloaded from crates.io. The hook requires Python 3.12 or newer.

The separate `Planner` trait driver deliberately uses ordered JSON for its generated fixtures. Applications embedding that crate should check their own Cargo features and compare public client behavior, especially if they convert ordinary JSON objects into ordered maps before planning.

## Upstream runtime tests

The same pinned checkout supplies four Connect host crates. Run their tests on Linux.

```sh
make planner-host-tests
make host-planner
# A short repeat for just the hosted worker and the Wasm crate’s native tests
make host-planner HOST_PLANNER_ARGS="--suites=hosted-worker-,wasm- --targets=rust,embedded"
```

The [build script](../scripts/build-planner-tests) runs Cargo in a temporary extraction. It changes the dispatch in Core and [resolves temporary directories and a helper executable](../scripts/planner-hosts.py) on the test machine. Connect's assertions, test data and storage code remain intact. Test cases run serially. The [runner](../scripts/test-host-planner.mjs) compares names, outcomes and per-thread counts against Rust for each backend. It writes each runner's output and counts under `build/planner-hosts`.

The following results are for one pass of all 22 executables, repeated with the same totals on Rust, linked Blood, a Blood process and Blood Wasm.

| Upstream crate | Passed | Ignored | Tests calling the planner | Submit | Head replay | Recovery |
|---|---:|---:|---:|---:|---:|---:|
| hosted-worker | 108 | 0 | 20 | 207 | 206 | 0 |
| local-host | 72 | 0 | 19 | 209 | 208 | 0 |
| platform-native | 360 | 11 | 179 | 3,914 | 7,318 | 5 |
| wasm | 70 | 0 | 1 | 3 | 3 | 0 |
| **All** | **610** | **11** | **219** | **4,333** | **7,735** | **5** |

A direct call means the name of the test thread appeared in the planner log. Helper threads can also call it. The other passing tests give context on the host behavior. The Wasm crate here is a native Rust test executable. Running the actual WebAssembly client requires the [linked runtime and SDK checks](linked-runtime.md).

### Interrupted ingest

The comparison above requires identical per-thread counts. A timing difference can put the upstream observer on a pending type declaration. When that happens, `local-host-ingest_crash` can report 32 head calls for one recovery and 30 for another even though both original tests passed. Inspect the per-thread TSV and the test log in `build/planner-hosts`. A different call count alone cannot establish what happened.

After `make planner-host-tests`, run `make ingest-replay` to exercise this specific timing. It runs the original 6,000-file process-death and power-loss cases. A relay between the native host and Blood holds the first declaration decision in the interrupted writer. It releases it only after the test's observer has seen a pending declaration at least twice. It compares the request and reply digests, checks that every extra head call is accounted for by a repeated declaration and requires both original tests to pass. Each case produced 30 submits and 32 heads in the controlled run. The two additional calls had the same input and output bytes as the writer's decision. This test is separate from `make host-planner` and leaves its strict comparison intact.

For comparable counts across all four targets, run
`make host-planner HOST_PLANNER_ARGS=--pause-ingest`. The test-only driver
pauses each interrupted writer at its first declaration until the observer
has reached it twice. It compares the complete mutation descriptions of each
writer and its two observations, and requires the original assertions and
identical call counts. The setting applies only to the ingest crash suite.
In the controlled run each target made 60 submissions, 64 head decisions
and zero recovery calls across its two imports. The default command continues
to compare unrestricted schedules, including the call counts.

## Indexed edits

An ordinary edit can start from one current record, explicit path holders and the catalog. Blood runs lifecycle logic before deciding which other documents may affect the draft. The adapter can answer a request for `candidates` with `StateView.link_targets`, `at_path_key` and `with_value`. Blood recomputes the required keys against the same view, verifies the returned query list and checks the actual candidates. A new write-enforced unique value requires this check even when validation is off. A separate response requests the whole collection when necessary. An intermediate request carries neither an accepted nor a rejected decision.

For a removal or move, Blood can request `referrers` by the old stem and configured identity. The host calls `StateView.referrers`. Blood asks for any other targets needed to decide whether these links resolved to the original record and whether a proposed spelling resolves to its new location. A second note with the same name in a different folder need not be rewritten. A path-derived move of a referrer or a change to a unique claim can still request the entire view. Requests above 4,096 possible referrers, 1,024 distinct link or path keys or 128 field lookups also use the complete view.

A correct index may return extra IDs. An index that omits matches or changes underneath a request violates the host contract. Where a host cannot provide complete indexes, use `try_full_plan` and a complete file inventory. The independent typed replay checks the two results, including all diagnostic messages.

To measure the adapter against the same frozen view, run `make planner-cost` after `make history-bridge`. The [fixture](../scripts/planner-cost.rs) supplies prebuilt title and link indexes and deliberately adds unrelated candidates. It verifies each decision against the pinned Core, checks the record reads and fails on any whole-collection enumeration by the focused planner.

Median milliseconds for 10,000 notes on a busy Linux x86-64 host with seven measured calls after one warm-up per case. Timings cover planning, including any round trips to the worker. They exclude opening the collection, building indexes, disk I/O and committing effects. The first four columns use focused reads. The full-view control serializes the entire collection for the same embedded library. Rust was timed during the embedded run.

| Submit operation | Rust | Embedded | Native child | WASM via Node | Embedded full view | Focused Blood record reads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Status change | 0.119 | 0.316 | 0.485 | 6.434 | 109.326 | 2 |
| Status on a linked note | 0.110 | 0.652 | 0.671 | 3.059 | 112.883 | 6 |
| New unique title on a linked note | 0.128 | 0.726 | 0.723 | 2.132 | 157.814 | 7 |
| Conflicting title | 0.065 | 0.692 | 0.782 | 2.978 | 152.656 | 7 |
| Delete | 0.037 | 0.793 | 0.787 | 2.291 | 263.836 | 12 |
| Move | 0.040 | 0.452 | 0.829 | 2.265 | 270.184 | 12 |
| Move and rewrite links | 0.087 | 0.964 | 1.078 | 2.932 | 445.228 | 14 |

At 50,000 notes the first four operations still used 2, 6, 7 and 7 record reads respectively. These counts include repeated lookups and the temporary application of accepted effects. The fixture also checks deletes, moves and moves with link rewriting. Two other notes refer to the target, one by a short name and one by a Markdown path. A high number of links or repeated field values can require many more candidates. The benchmark uses synthetic inputs and deliberately small edits.

## Embedding the planner in a Rust process

The [Rust binding](embedding.md#rust) owns a Blood session on the caller’s thread. The callback below lets the typed planner reuse that session. It exchanges UTF-8 bytes directly and has no child process or Node dependency.

```rust
let mut session = mdbase_blood::Session::new()?;
let planner = mdbase_blood_planner::BloodPlanner::with_transport(
    move |bytes| session.exchange(bytes),
    file_ids,
);
let decision = planner.try_plan(&mutation, &state, &options)?;
```

Use the same library and Rust sources as the driver. A standalone host should handle the outer I/O result before looking at the inner plan or refusal. It must check any error retained by its state view before acting on either result. The engine session can be reused across collections with `for_collection`, which gives each one a separate inventory. The test-only [staging script](../scripts/stage-binding) links the driver to the shared library beside it.

## Host contract

The worker accepts one UTF-8 JSON line per caller request with `action: "plan_mutation"` and `protocol: "mdbase-blood/plan/2"`. The equivalent one-shot operation uses `op: "plan_mutation"`. The caller supplies a frozen `state` and one `mutation`. The request has no access to a running collection. The reply contains a plan or an attributed rejection. The rejection’s `reason` is independent of `details`, which can be absent, a record ID, a revision or a mapping. An operation-specific rejection carries a zero-based `op_index`. Error replies from malformed snapshots have no protocol success marker and are treated as host errors.

- [Encoding](../bindings/connect-planner/src/input.rs) includes a record ID for every document, file descriptors, referenced tombstones and retained bodies, the inclusion rules, clock and seed. A pure file upload or external document write can use just its source, destination owners and catalog. A mixed batch with multiple record moves requests the complete view. A previously unseen owner of a generated path invalidates the tentative plan and triggers another lookup.
- `StateView` provides no iterator over binary files. Supply known file IDs to `BloodPlanner::spawn` or `register_files` when loading a snapshot. An empty inventory suffices for an empty replica. IDs introduced by later operations are remembered. A caller switching collections can use `for_collection` to start a separate inventory and counters on the same worker.
- The native child runs `build/mdbase --session`. The [Node transport](../scripts/wasm-planner.mjs) forwards JSON directly to the same Blood handler in WASM. It never converts 64-bit values to JavaScript numbers.
- A low-level Core decision assumes its inputs have already been classified. In particular a document observation can name a resource and an ordinary file put can use a live record ID. Use `mdbase_blood_planner::check_storage_roles(view, &plan)?` before materializing effects in a store with one role per identity. This optional check replays the plan in a temporary overlay. The standalone history, local and synced writers already refuse those inputs. The test comparison invokes the raw planner so these differences in responsibility stay visible.
- [Decoding](../bindings/connect-planner/src/output.rs) constructs the pinned Rust plan types. The adapter checks each accepted plan against a temporary Connect overlay. The caller remains responsible for checking store errors and committing atomically.
- `try_plan` distinguishes a failed RPC from a domain rejection. The upstream trait has no channel for worker failure. A broken worker stops the isolated experiment and cannot produce a commit or silently dispatch to the Rust planner. Restart the worker after a transport error.

The adapter is synchronous and bound to one thread. Clones share a single transport. A malformed reply or an I/O error in the exchange makes that transport unavailable to every clone. It assumes a trusted worker, a consistent local state view, and at most 128 MiB per message. It has no worker watchdog. Large plans still copy full data. Keep this integration confined to a test process.
