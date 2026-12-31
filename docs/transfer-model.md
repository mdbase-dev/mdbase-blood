# Finite model of attachment transfer

An attachment crosses the device’s private store, a shared byte store and the ordered log. These stores have no shared transaction. [The model](../models/src/transfer_tests.blood) checks four rules of [SharedFiles](../lib/sdk/shared-files.mjs) and [native sync](../bindings/host/src/peer_sync.blood) at every point where a process can stop.

1. Verify every object of a proposal in the shared store before sending the proposal to the log.
2. Take the outcome only from the log. A reply to an append is not a receipt.
3. Fetch the files that are live in the confirmed view, after receiving it.
4. Fetch missing files on a retry even if the log has nothing new.

## Run

Use `make models` for the proofs and `make models-transfers` on Linux to replay the complete graph through SQLite with Wasm, embedded native Blood and the standalone host. To run selected parts by hand, use the following commands.

```sh
python3 scripts/models.py --offline --filter 'model: attachment'
python3 scripts/models.py --offline --filter 'edges: attachment' > build/transfer-edges.log
node --no-warnings scripts/model-transfers.mjs build/transfer-edges.log
```

The first command runs the proofs and the controls. The other two replay the transitions through the JavaScript host with SQLite, then test recovery with `build/mdbase-local`. The replay needs that program and `build/mdbase.wasm`. Add arguments such as `wasm:album,capture`, `embedded`, `native:replace` or `standalone` to select a host and cases. The `native` replay starts a process for each planner call and is much slower.

## State and steps

Two devices, `a` and `b`, each have a private byte store and a replica. There are at most two log entries and two distinct contents. A device can prepare a proposal, check or copy its first or second object, append, read one entry back, fetch one live object, or crash. A crash discards the proposal and its progress. It can happen between any two steps, any number of times. Losing the reply to an append is an append followed by a crash. A proposal also survives its own append, so it can be delivered again, including after the other device has written.

| Case | Situation | Model states / transitions | Implementation states / transitions |
| --- | --- | ---: | ---: |
| `separate` | Each device adds its own file | 397 / 3,296 | 718 / 6,012 |
| `same-path` | Both claim one path, so one is refused | 193 / 1,504 | 298 / 2,330 |
| `same-bytes` | Both add the same contents at different paths | 217 / 1,772 | 217 / 1,772 |
| `replace` | `a` queues a file and then its replacement | 77 / 612 | 77 / 612 |
| `album` | One mutation carries two objects | 41 / 333 | 41 / 333 |
| `capture` | `a` starts before its bytes and intent are saved | 25 / 250 | 25 / 250 |
| `damaged` | The shared row for `a`'s file already has wrong bytes | 75 / 581 | 75 / 581 |
| Total | | 1,025 / 8,348 | 1,451 / 11,890 |

The checker requires these invariants in every state:

- Each file named by the log has correct bytes in the shared store, including replaced versions.
- Each device knows a prefix of the log.
- A device holds only its own contents and contents named by entries it has received.
- A device keeps the source of every file it submitted, including refused and replaced ones.

## What runs the production code

The refinement check calls the production planner, archive code and `transfer_manifest` through `replica_request`. It restores all three archives from JSON for every transition and compares prefixes, queues, receipts, the retained refusal, live files, stored bytes and each reply. The byte stores and the copy loop in this check are small Blood stand-ins, because the real ones need the SQLite host package.

[The replay](../scripts/model-transfers.mjs) covers that gap for JavaScript. It drives the shipped `SharedFiles`, `SQLiteFileStore`, `StoredReplica` and `StoredReplicaLog` with binary contents. Gates pause the real `append` before each object, before the log and during recovery from a failed upload. With both Wasm and the embedded native engine it covers all 8,348 model transitions in 18,129 steps across 1,071 fresh histories per backend. Each run includes 2,225 device restarts. A crash rejects the pending call and reopens that device's databases.

For the standalone program the replay builds each of the 156 distinct durable states and runs 616 ordinary `peer sync` commands. Both devices must reach the log head with every live file. In the six healthy cases one more sync must copy nothing. In all eight durable states of `damaged`, one upload must remain pending and its owner must still receive the other file.

## Counterexamples

Each omission must fail. The first four fail in the abstract rules, which shows the invariants can detect them. The implementation check also catches early append, trusted presence, undo and fetch once, along with the remaining four.

| Omission | Shortest trace found |
| --- | --- |
| Append before copying | `offer-a → append-a` |
| Trust that a shared row is correct because it exists | `offer-a → copy-1-a → append-a` |
| Delete uploaded bytes after losing an append race | `offer-a → copy-1-a → append-a → offer-b → copy-1-b → append-b` |
| Collect shared objects the log does not name | `offer-a → copy-1-a → collect-a → append-a` |
| Fetch only when the last read returned an entry | Ends `read-b → read-b → fetch-b` |
| Treat an append reply as a receipt | `offer-a → copy-1-a → append-a` |
| Upload the whole private store | `offer-a → copy-1-a` |
| Fetch replaced versions | Ends `read-b → read-b → fetch-b` |
| Delete the source of a refused file | Ends `read-b → offer-b` |

The undo case fails only with equal contents. Device `b` deletes the object that `a`'s accepted entry uses. The collection case applies to any future cleanup of the shared store. A check against the current log is not enough, because an object is unreferenced between its upload and its append.

## Progress

Both devices eventually settle and hold every live file, in every case except `damaged`. The checker allows unlimited crashes. It assumes strong fairness. Each other step that keeps becoming possible must eventually be taken. Weak fairness is not enough, since a process could stop just before every append. For each case, removing a needed assumption gives an infinite counterexample. For example, `album` needs both copy steps. Fetching only with new entries fails even with every assumption.

In `damaged`, device `a` never appends the faulty entry. An earlier implementation ended each round on upload failure. It learned of the other device’s photo but never fetched the bytes. Restoring that rule in the model gives an infinite counterexample, even with fair retries.

The fixed hosts attempt to download the live, confirmed files before returning the upload error. The model proves that the other file eventually arrives under the stated assumptions, while the failed entry stays pending. A crash can interrupt that recovery too. The [standalone](../test/native-peer-files.mjs) and [SDK](../test/sdk/files.mjs) regressions reproduce both a damaged shared row and a missing local upload source. All six failed before the fix. Each now downloads the unrelated photo on the first failed sync, then publishes the blocked change once after repair.

## Limits

These are exhaustive results for seven small configurations. They do not extend by themselves to more devices, files or entries.

- Offers and reads carry one entry. Pages with several entries are not explored here. The standalone recovery runs use the default page size.
- Each device has at most one outstanding proposal. An older one still in transit after a new offer is not modelled.
- Stores are trusted, immutable and never lose rows. SHA-256 is treated as free of collisions.
- A simulated crash falls between durable steps. It does not test torn writes, power loss or SQLite. [The interruption test](../test/sdk/file-interrupt.mjs) kills real processes around each commit.
- The Blood copy loop in `peer_bytes.blood` is checked only through whole syncs, not step by step.
- Progress says nothing about time, and depends on the fairness assumptions.
