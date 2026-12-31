# Finite models of the running engine

Run `make models` from this checkout. It builds nine small specifications in Blood. Eight check the actual native engine. A ninth models the order of storage operations. All use [Blood's verify library](https://github.com/anomalyco/blood/tree/5e39bf1df33b6f948a10ad29dc8060682bf0233d/pkg/verify). It also sends every complete editor schedule and every edge of the two exchange graphs and the scanner graph through both shipped JavaScript clients.

The ordinary engine has no dependency on verify. The optional models use [a separate package lock](../models/package.lock) and the same compiler as the engine. Their first run outside the offline kit needs access to the pinned upstream package. `python3 scripts/models.py --offline --release` runs just the Blood checks with optimizations on a primed cache or from the offline kit.

[The build script](../scripts/models.py) copies production sources byte for byte into an isolated package with the verification-only files. It disables the verdict cache. `explore` checks reachable model states. `try_refine_out` then visits the implementation states and compares outcomes and restored snapshots with the model. The test requires `Proved`. A budget limit, sampling, an incomplete walk or an unknown result fails. The model checker also attempts actions outside the legal input alphabet of each state.

| Model | Abstract states | Model transitions | Implementation states | Implementation transitions |
| --- | ---: | ---: | ---: | ---: |
| Request-idempotent lease recovery | 75 | 693 | 147 | 1,361 |
| Non-idempotent lease recovery | 64 | 590 | 101 | 931 |
| Two editors, rename and outside change | 214 | 974 | 523 | 2,091 |
| Disjoint offline creates | 21 | 273 | 21 | 273 |
| Competing offline creates | 13 | 169 | 13 | 169 |
| Atomic loans with lost acknowledgements | 120 | 840 | 249 | 1,743 |
| Review of two rejected drafts | 19 | 190 | 19 | 190 |
| Folder notifications and retries | 16 | 208 | 56 | 728 |
| Attachment transfer across seven cases | 1,025 | 8,348 | 1,451 | 11,890 |
| Repair from two incomplete devices | 709 | 3,878 | 1,165 | 6,277 |

Together these sixteen configurations reach 3,745 implementation states and 25,653 transitions.

## SQLite decisions for a single edit

The [publication model](publication-model.md) separately explores 2,878 states and 11,241 transitions in three configurations. It checks the protocol under process kills, power cuts, an outside writer and a lost lease. Its file and SQLite operations are stand-ins. These counts are separate from the engine comparisons above.

## Repair from offline devices

[The repair model](repair-model.md) checks who can supply a missing logged version, including the case where a private draft matches a future log entry. It compares 100 pairs of histories and checks progress with two incomplete sources.

## Attachment transfer

[The transfer model](transfer-model.md) checks publication, interruption, corruption and eventual delivery. It found a case where even unlimited retries could leave an unrelated download unavailable. The previous behavior remains a negative control. Run `make models-transfers` for a cross-check with SQLite and the real byte stores.

## Folder notifications and retries

[Notification rules](../models/src/notification_tests.blood) track which of two notes with the same basename differ from their accepted contents, even if an event was lost or already consumed. Edits can also restore the original bytes. The implementation feeds Linux event records to the [production decoder](../src/write_events.blood), then simulates comparing the returned paths or performing a full check. The verifier compares each decision and retry with what the independent record of edits requires.

Twelve negative controls produce counterexamples. For example, reusing the queue after a conflict can miss an edit on the next save. Dropping a single write without an overflow indication also breaks the guarantee in two steps. This last case explains why [notification checks](recovery.md) require explicit opt-in. The model assumes observable changes on watched directories. It checks neither actual kernel delivery nor concurrent disk I/O. The process interruption and outside-edit tests exercise those paths separately.

## Workers

[Lease rules](../models/src/lease_tests.blood) describe a queued run with one step, one provider, two workers and one possible lease expiry. The checker explores competing claims, a worker reclaiming its own expired lease, cancellation, a policy revocation, redelivery, a fresh handler attempt, a late reply, an incorrect attempt ID and a wrong worker. Snapshot restoration round-trips the actual runtime state through JSON.

A completion needs the current worker and token, an authorized dispatch under that lease and the matching attempt. A replayable attempt may retrieve the identical saved result. A fresh attempt keeps the logical invocation identity. If an uncertain effect cannot safely be replayed, recovery must record uncertainty. Rejected commands must preserve state.

The abstract model also checks that a run eventually stays terminal if the scheduler fairly offers claims, starts and matching responses. Drop any one assumption and an infinite counterexample must exist. This is conditional progress in the specified model. The separate [process death scenarios](testbed.md) check real SQLite behavior.

Three deliberately faulty worker integrations must produce traces. For example, a host that puts a fresh lease token on an old worker's reply fails after `claim → dispatch → expire → reclaim → redeliver → late reply`, even when the same worker name is reused.

## Editors

[Editor rules](../models/src/edit_tests.blood) model one task with a referring note. Alice and Bob can each read and conditionally save once, with one rename and one external change. Every order respecting each editor's read before save is included. A preview, a late-failing batch and a stale sync are checked from every reached history. The oracle inspects exact Markdown bytes including comments and body, version, open-task membership, rewritten links and reverse links. Save and restore clone the resident session including its warm indexes. Snapshot identity separates different orders of the six one-shot operations. Self-loops are compared by visible state and results. Unobservable changes inside a cache need separate tests.

The first model grouped too many histories under one state. Blood stopped at the per-state limit of 64 and reported `Unknown`. Including the versions returned by the rename and external change separated those histories. An independent enumeration counts 1, 4, 14, 42, 102, 180 and 180 histories at successive depths, totaling 523. Four faulty hosts must expose a dropped version guard, committed preview, surviving prefix of a failed batch and a missed reference rewrite.

[The public-client replay](../scripts/model-sessions.mjs) visits all 180 complete orderings with a fresh session per order. At each prefix it checks the collection and repeats the checks after each of the three additional probes. Each backend produced 5,040 observations, 156 accepted editor saves and 204 stale saves. The observation digests matched.

## Offline exchange

[Exchange rules](../models/src/replica_tests.blood) start with two peers. Each holds a durable offline create with a distinct ID. One configuration gives them separate paths. In the other both claim the same path. The finite model stores the order of accepted IDs, a known prefix for each peer and two refusal flags. It has no record planner, JSON, packets or checksums.

Each writer can send its current proposal, deliver an old one, read the next entry, replay the first entry, retry its original local key with a changed payload or receive a corrupted packet. The thirteenth choice is a restart. Repeated actions are unrestricted. Every append reply can be lost. An accepted entry can only clear the originating queue after readback. A refusal must leave a recoverable copy of the exact request.

The implementation checker saves and restores all three complete JSON archives. It compares the actual log prefix, pending operations, retained rejections, receipt ownership, record IDs, confirmed and visible Markdown bytes and all action outcomes. The counts above are asserted, including depth six for the disjoint case and four for the collision. Four faulty integrations have to fail. They confirm a proposal early, erase a rejected draft, reset the log on a lost race and change the key on retry. The checker found a lost draft after `send-a → read-b → send-b`.

Both peers eventually agree and settle both edits under weak fairness of four actions. Each peer must continue to have delivery opportunities for both sends and reads. Send opportunities include a chance to replan and reject a conflict. With any one assumption removed, the checker requires an infinite counterexample in both configurations. This is a progress property of these two finite models.

[An independent public-client walk](../scripts/model-replicas.mjs) traverses the graphs using the two packaged clients. At every edge it restores the three archives, checks the response and the new state against a short reference log, and compares exact serialized results for all equivalent paths. Native and WASM must produce identical transcript digests. The [resident walk](../scripts/model-resident.mjs) reaches each state along a shortest path from a new pair of offline devices. It keeps the clients open through retries, bad packets and duplicate deliveries, then explicitly closes all three sessions and reopens each archive. For each transition it runs a query before checking record reads, optimistic and confirmed ID lookups, receipts, version deltas, views and every serialized byte. Both builds matched the reference walk at all 442 edges, with 250 additional prefix transitions, 34 complete restarts and 796 checks of the three endpoints per build. This covers the in-memory clients. [Separate tests](replica.md) exercise the SQLite host, folder journal and competing processes.

## Atomic checkout and return

[The scanner model](../models/src/loan_tests.blood) starts with one available instrument on a single offline device. Alice and Bob each have one checkout request. A third request returns the instrument. Each valid operation creates an audit note and updates the scanner note conditional on its observed revision. A fourth request writes to the scanner and then attempts to create a second note at the same path. If either part fails, neither change may be visible. Every request can be repeated with its original ID, including a refusal after the scanner has become available again.

Delivery sends one queued entry to a local log and loses the reply. Reading one entry back is the only way to confirm it. A restart may happen at any time. The graph checks the visible inventory, confirmed inventory, log, held status, historical revisions and receipts at each step. Different capture points and serialized rejections can yield distinct archives at the same logical state. The longest shortest path to one of the 249 archive pairs takes ten steps.

With repeated opportunities to send and read, the reference model eventually stays caught up. Removing either fairness assumption produces a cycle that never catches up. Five changes to the driver each have a short counterexample.

| Deliberate fault | One failing trace |
| --- | --- |
| Submit a prefix of a failing batch | Late path collision |
| Drop a revision guard | Return the still available scanner |
| Give a retry a new key | Alice checks out, then retries |
| Confirm before readback | Alice checks out, then sends |
| Read a receipt from the latest state | Alice checks out, then the scanner is returned |

[The JavaScript walk](../scripts/model-loans.mjs) uses an independent reference journal. It compares native and Wasm transcripts including all serialized archives, replies and paths through the graph. It checks that a retry or restart leaves the archives byte-identical and that the first receipt still describes a held scanner after a return.

On Linux, `make models-sqlite` also runs [the SQLite walk](../scripts/model-loans-sqlite.mjs). Every edge starts from a fresh copy of a closed pair of databases. First the Blood CLI performs the operation and Node with the Wasm engine reopens it. Then a Wasm-backed writer performs it and the native CLI reopens it. Both hosts must recover the same log and device, with the generation increasing once for each changed database. The test covers 3,486 transitions with orderly restarts. Exactly 776 transitions change a database generation. It is separate from the interruption tests.

## Review of two rejected drafts

[The review model](../models/src/choice_tests.blood) starts two peers offline. An author claims two paths before the field device can publish either of its own files. The reviewer chooses a revised copy of each. An edit to the first line of the second file can reach the log at any point before confirmation. The proposed answer touches the last line. An ordinary three-way merge could combine both edits, so this tests whether a conditional answer really requires the version shown on screen.

The model distinguishes a saved intent, a durable receipt, release of the old requests, and the eventual decision at the log. It checks request IDs, pending and confirmed bytes, the old rejections and the authority to release them. It also checks the response to each action. Changing the reviewed bytes before submission must leave both drafts alone. A change reaching the log after submission must leave the replacement up for review. A retry in the other order must receive the current result, even after another rejection. Reusing the key with changed text must fail. All nine injected errors produce short traces.

| Fault | One failing sequence |
| --- | --- |
| Refresh the user's review silently | Read, remote edit, exchange, choose |
| Infer a missing answer | Read, omit one file |
| Release the originals early | Read, choose |
| Write only half the replacement | Read, choose, save |
| Retry with a new request ID | Read, choose, save twice |
| Drop the revision guard | Read, choose, restart, remote edit, exchange |
| Forget the original answer | Read, choose, restart, retry |
| Allow a different answer under the same ID | Read, choose, restart, change the chosen text |
| Keep returning a pending receipt | Read, choose, restart, exchange, retry |

`make models-review` exports every transition and [replays the graph](../scripts/model-review.mjs) with real SQLite files. The driver computes a shortest path to each source state, then starts from a fresh directory for every edge. For each of standalone Blood and Wasm, 74 edges issue a command and 116 check the state when the controller cannot act. The two runs killed 318 processes including path setup. Both inspect the manifest, note bytes, local database and log. Retrying after an existing SQLite receipt can skip the native commit callback, so the driver uses the Wasm host’s return hook for that cut in both runs. The test covers process interruption. It does not simulate power loss.

## Interpretation

These are finite state-space results. The bounds, the state projections, the driver and the compiler all matter. The results do not cover arbitrary collections, every possible schedule, an indefinite sequence of recoveries, external provider behavior, the JavaScript runtime, filesystem durability or Blood memory safety. The native model check and public WASM replay are separate evidence.
