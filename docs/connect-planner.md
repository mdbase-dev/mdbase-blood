# Running Connect with the Blood planner

The [experimental Rust adapter](../bindings/connect-planner/src/lib.rs) implements Connect’s `Planner` trait. Connect retains its device, queue, store, client API and entry verifier. Blood decides what a mutation does to the collection. The integration uses test fixtures and a local fake log. No production account or network service is involved.

This differs from [standalone peers](replica.md), where Blood owns the queue and replay as well. The portable archive and exchange format belong to that separate experiment.

## Reproduce the experiment

Start with the compiler and [build prerequisites](../README.md#try-it). Set `CONNECT` to a Git checkout containing `ee2e6890c78ad2f9db1f9870b0f63ce2fb579f03`. The default is `../mdbase-connect`. Run these targets one at a time from the project root.

```sh
make all
make replica-oracle
make replica-bridge
make connect-parity
```

The scripts extract the pinned source below `.reference` and use `rcargo` when present, otherwise Cargo. Each test executable stays in `build`. The default native and WASM builds have no Rust dependency.

[The driver](../scripts/replica-bridge.rs) installs a planner for each device through Connect’s ordinary constructor. Runs with just one backend use it for every device. The mixed-device tests rotate Rust, native Blood and WASM through all six possible assignments. Each observation is compared with the original Rust replica, including the final state on each device. You can also request one assignment or a separate audit.

```sh
node scripts/replica-bridge.mjs wasm,native,rust
node scripts/replica-bridge.mjs native --audit
```

The audit asks for a second plan over the complete view, checks the typed decisions agree, then compares every accepted `Planned` with Rust. For a refusal the device experiment compares all fields except message strings. It returns the Blood decision to Connect in every case.

## Check independent inputs

```sh
make oracle
make history-bridge
make typed-plans
make planner-boundaries
make planner-tests
make upstream-planner
```

[Typed histories](../scripts/typed-plans.mjs) generate edits and expected observations with the existing differential suites. The [driver](../scripts/history-bridge.rs) supplies each edit as a typed `Mutation`. It installs Blood’s effects in a Rust `MemState` before asking for the next plan, with retained bodies available through `StateView`. Each decision must agree on the complete and targeted views. The driver reports exact matches separately from matches that allow different diagnostic prose. Logs and differences include full test documents. Use synthetic data only.

[Boundary cases](../scripts/planner-boundaries.mjs) submit independent mutations at all three stages. They retain map insertion order, compare rejection precedence within batches, and exercise stale identities, unknown paths, overlapping Unicode body edits, task lifecycles, links with shadowed names and nested lists at the writer limits. The fixture uses `JSON.rawJSON` to send exact 64-bit counters and numeric lexemes. The low-level adapter does not prevalidate the request in Rust. The pinned Core supplies the independent reference answer once Blood has responded.

[Upstream assertions](../scripts/build-planner-tests) compile the Core integration modules that call the public planner and the replica unit tests from the pinned commit. This uses a dispatch hook at the entry of `mdbn_core::plan` in a disposable extraction. The hook runs before Core request validation. A Rust baseline identifies which replica tests actually enter the planner. [The runner](../scripts/test-upstream.mjs) checks each test name and counts submissions, head replays and recoveries independently. One thread handles one test at a time. Detailed logs live in `build/up-*.log`.

## What matched

All figures below use the pinned Connect revision and Blood 0.0.26 on Linux x86-64. The comparisons cover overlapping sets of fixtures.

| Check | Native Blood | WASM |
| --- | --- | --- |
| Typed decisions in 11,226 histories, excluding diagnostic wording | 20,663 / 20,663 | 20,663 / 20,663 |
| Decisions including diagnostic wording | 18,668 / 20,663 | 18,668 / 20,663 |
| Generated boundary decisions, excluding diagnostic wording | 8,004 / 8,004 | 8,004 / 8,004 |
| Boundary decisions including diagnostic wording | 7,694 / 8,004 | 7,694 / 8,004 |
| Core integration tests in eight modules | 151 / 151 | 151 / 151 |
| Replica tests which call the planner | 464 / 464 | 464 / 464 |
| Original record preserved after an injected pre-commit read failure | 10 / 10 | 10 / 10 |

The typed replay included 4,528 submissions, 8,308 decisions at the head of the log and 7,827 recovery calls. It compared all fields including the 3,737 rejections, clearing only message strings for the structured check. This includes diagnostic order, locations, tiers, severity, the operation index and typed detail values. Final observations matched for every history. Blood includes the field, conflicting path, missing type or failing lifecycle expression when available. Use the code, reason and typed details for decisions. For example, Blood explains an unavailable Markdown base in prose where Core returns a machine label. These messages are specific to the verbose planner interface. Compact history receipts retain only the codes.

The boundary run covered 4,442 rejections and 3,562 accepted plans. The extra storage role check blocked 54 of these proposals. It does not change the raw decision or affect the comparison. They include deliberately misclassified inputs. This exercise makes no claim about which operations an application or service would admit.

Of the Core tests, 120 actually invoked the planner, making 18,306 calls per backend. All 1,527 replica tests passed with the original Rust planner. The 464 which called it made 27,929 calls per backend. The checks matched the number of submissions, head calls and recoveries **within each test**. The same pre-commit fault experiment also passed against Rust.

The [additional fault test](../scripts/replica-faults.rs) blocks pending publication to find the actual boundary. It then reruns a deletion with each earlier store read failing in turn. Each time it requires the submission to fail, the queue to stay empty and the original document to remain present both in the store and on disk after settling. Reads after publication can fail while the deletion is already durable. This test makes no rollback claim for those failures.

The separate device exercise compared 2,012 observations over 275 scenarios per run. Both single-engine runs and all six mixed assignments converged. Separate audits on each target compared 3,065 accepted plans and 85 refusals. Those plans included 4,053 effects and 60 recorded conflicts. All comparisons use a fake log and synthetic documents.

## Indexed edits

An ordinary edit can start from one current record, explicit path holders and the catalog. Blood runs lifecycle logic before deciding which other documents may affect the draft. The adapter can answer a request for `candidates` with `StateView.link_targets`, `at_path_key` and `with_value`. Blood recomputes the required keys against the same view, verifies the returned query list and checks the actual candidates. A new write-enforced unique value requires this check even when validation is off. A separate response requests the whole collection when necessary. An intermediate request carries neither an accepted nor a rejected decision.

For a removal or move, Blood can request `referrers` by the old stem and configured identity. The host calls `StateView.referrers`. Blood asks for any other targets needed to decide whether these links resolved to the original record and whether a proposed spelling resolves to its new location. A second note with the same name in a different folder need not be rewritten. A path-derived move of a referrer or a change to a unique claim can still request the entire view. Requests above 4,096 possible referrers, 1,024 distinct link or path keys or 128 field lookups also use the complete view.

A correct index may return extra IDs. An index that omits matches or changes underneath a request violates the host contract. Where a host cannot provide complete indexes, use `try_full_plan` and a complete file inventory. The independent typed replay checks the two results, including all diagnostic messages.

To measure the adapter against the same frozen view, run `make planner-cost` after `make history-bridge`. The [fixture](../scripts/planner-cost.rs) supplies prebuilt title and link indexes and deliberately adds unrelated candidates. It verifies each decision against the pinned Core, checks the record reads and fails on any whole-collection enumeration by the focused planner.

Median milliseconds for 10,000 notes on Linux x86-64 with seven measured calls after one warm-up per case. Readers observe the same pre-indexed in-memory store. Timings cover planning, including any round trips to the worker. They exclude opening the collection, building indexes, disk I/O and committing effects.

| Submit operation | Rust in process | Native focused | Native full | WASM focused | WASM full | Record reads with focused Blood |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Status change | 0.093 | 0.290 | 48.905 | 0.768 | 50.373 | 2 |
| Status on a linked note | 0.131 | 0.723 | 43.188 | 1.050 | 50.683 | 6 |
| New unique title on a linked note | 0.110 | 0.599 | 67.361 | 1.010 | 107.935 | 7 |
| Conflicting title | 0.058 | 0.358 | 61.422 | 1.011 | 118.272 | 7 |

At 50,000 notes the same four operations still used 2, 6, 7 and 7 record reads respectively. These counts include repeated lookups and the temporary application of accepted effects. The fixture also checks deletes, moves and moves with link rewriting. Two other notes refer to the target, one by a short name and one by a Markdown path. A high number of links or repeated field values can require many more candidates. The benchmark uses synthetic inputs and deliberately small edits.

## Host contract

The worker accepts one UTF-8 JSON line per caller request with `action: "plan_mutation"` and `protocol: "mdbase-blood/plan/1"`. The equivalent one-shot operation uses `op: "plan_mutation"`. The caller supplies a frozen `state` and one `mutation`. The request has no access to a running collection. The reply contains a plan or an attributed rejection. The rejection’s `reason` is independent of `details`, which can be absent, a record ID, a revision or a mapping. An operation-specific rejection carries a zero-based `op_index`. Error replies from malformed snapshots have no protocol success marker and are treated as host errors.

- [Encoding](../bindings/connect-planner/src/input.rs) includes a record ID for every document, file descriptors, referenced tombstones and retained bodies, the inclusion rules, clock and seed. A pure file upload or external document write can use just its source, destination owners and catalog. A mixed batch with multiple record moves requests the complete view. A previously unseen owner of a generated path invalidates the tentative plan and triggers another lookup.
- `StateView` provides no iterator over binary files. Supply known file IDs to `BloodPlanner::spawn` or `register_files` when loading a snapshot. An empty inventory suffices for an empty replica. IDs introduced by later operations are remembered. A caller switching collections can use `for_collection` to start a separate inventory and counters on the same worker.
- The native child runs `build/mdbase --session`. The [Node transport](../scripts/wasm-planner.mjs) forwards JSON directly to the same Blood handler in WASM. It never converts 64-bit values to JavaScript numbers.
- A low-level Core decision assumes its inputs have already been classified. In particular a document observation can name a resource and an ordinary file put can use a live record ID. Use `mdbase_blood_planner::check_storage_roles(view, &plan)?` before materializing effects in a store with one role per identity. This optional check replays the plan in a temporary overlay. The standalone history, local and synced writers already refuse those inputs. The test comparison invokes the raw planner so these differences in responsibility stay visible.
- [Decoding](../bindings/connect-planner/src/output.rs) constructs the pinned Rust plan types. The adapter checks each accepted plan against a temporary Connect overlay. The caller remains responsible for checking store errors and committing atomically.
- `try_plan` distinguishes a failed RPC from a domain rejection. The upstream trait has no channel for worker failure. A broken worker stops the isolated experiment and cannot produce a commit or silently dispatch to the Rust planner. Restart the worker after a transport error.

This is a synchronous, single-threaded process bridge. It assumes a trusted worker, a consistent local state view, and at most 128 MiB per message. It has no worker watchdog. Large plans still copy full data. Keep this integration confined to a test process.
