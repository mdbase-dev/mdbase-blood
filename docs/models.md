# Finite models of the running engine

Run `make models` from this checkout. It builds two small specifications in Blood and compares them with the actual native engine using [Blood's verify library](https://github.com/anomalyco/blood/tree/5e39bf1df33b6f948a10ad29dc8060682bf0233d/pkg/verify). It also sends every complete editor schedule through both shipped JavaScript clients.

The ordinary engine has no dependency on verify. The optional models use [a separate package lock](../models/package.lock) and the same compiler as the engine. Their first run outside the offline kit needs access to the pinned upstream package. `python3 scripts/models.py --offline --release` runs just the Blood checks with optimizations on a primed cache or from the offline kit.

[The build script](../scripts/models.py) copies production sources byte for byte into an isolated package with the verification-only files. It disables the verdict cache. `explore` checks reachable model states. `try_refine_out` then visits the implementation states and compares outcomes and restored snapshots with the model. The test requires `Proved`. A budget limit, sampling, an incomplete walk or an unknown result fails. The model checker also attempts actions outside the legal input alphabet of each state.

| Model | Abstract states | Model transitions | Implementation states | Implementation transitions |
| --- | ---: | ---: | ---: | ---: |
| Request-idempotent lease recovery | 75 | 693 | 147 | 1,361 |
| Non-idempotent lease recovery | 64 | 590 | 101 | 931 |
| Two editors, rename and outside change | 214 | 974 | 523 | 2,091 |

## Workers

[Lease rules](../models/src/lease_tests.blood) describe a queued run with one step, one provider, two workers and one possible lease expiry. The checker explores competing claims, a worker reclaiming its own expired lease, cancellation, a policy revocation, redelivery, a fresh handler attempt, a late reply, an incorrect attempt ID and a wrong worker. Snapshot restoration round-trips the actual runtime state through JSON.

A completion needs the current worker and token, an authorized dispatch under that lease and the matching attempt. A replayable attempt may retrieve the identical saved result. A fresh attempt keeps the logical invocation identity. If an uncertain effect cannot safely be replayed, recovery must record uncertainty. Rejected commands must preserve state.

The abstract model also checks that a run eventually stays terminal if the scheduler fairly offers claims, starts and matching responses. Drop any one assumption and an infinite counterexample must exist. This is conditional progress in the specified model. The separate [process death scenarios](testbed.md) check real SQLite behavior.

Three deliberately faulty worker integrations must produce traces. For example, a host that puts a fresh lease token on an old worker's reply fails after `claim → dispatch → expire → reclaim → redeliver → late reply`, even when the same worker name is reused.

## Editors

[Editor rules](../models/src/edit_tests.blood) model one task with a referring note. Alice and Bob can each read and conditionally save once, with one rename and one external change. Every order respecting each editor's read before save is included. A preview, a late-failing batch and a stale sync are checked from every reached history. The oracle inspects exact Markdown bytes including comments and body, version, open-task membership, rewritten links and reverse links. Save and restore clone the resident session including its warm indexes. Snapshot identity separates different orders of the six one-shot operations. Self-loops are compared by visible state and results. Unobservable changes inside a cache need separate tests.

The first model grouped too many histories under one state. Blood stopped at the per-state limit of 64 and reported `Unknown`. Including the versions returned by the rename and external change separated those histories. An independent enumeration counts 1, 4, 14, 42, 102, 180 and 180 histories at successive depths, totaling 523. Four faulty hosts must expose a dropped version guard, committed preview, surviving prefix of a failed batch and a missed reference rewrite.

[The public-client replay](../scripts/model-sessions.mjs) visits all 180 complete orderings with a fresh session per order. At each prefix it checks the collection and repeats the checks after each of the three additional probes. Each backend produced 5,040 observations, 156 accepted editor saves and 204 stale saves. The observation digests matched.

## Interpretation

These are finite state-space results. The bounds, the state projections, the driver and the compiler all matter. The results do not cover arbitrary collections, every possible schedule, an indefinite sequence of recoveries, external provider behavior, the JavaScript runtime, filesystem durability or Blood memory safety. The native model check and public WASM replay are separate evidence.
