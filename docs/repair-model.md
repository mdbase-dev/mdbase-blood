# Finite model of attachment repair

The shared attachment bytes can be lost while the log survives. `repair_inventory` in [the backup planner](../src/replica_backup.blood) lists every version the log needs and which of them a checkout may put back. [The model](../models/src/repair_tests.blood) checks that decision with the real archives and planners.

```sh
python3 scripts/models.py --offline --filter 'model: repair'
```

## Situation

The shared store starts empty. Version 1 of a photo was there at the start, entry one replaced it with version 2, and entry two deletes the photo and adds file 4. Entry two arrives during the run, and its upload is lost too.

- Device `a` has read nothing yet. It holds version 1 and an unsent draft with file 4 and private file 8. It therefore has the bytes of entry two before it knows that entry. Once it does, its draft can be refused.
- Device `b` joined after entry one. It holds version 2 and never had version 1.

Each device can read one entry, fetch a live file, plan a repair, try one row or crash. A crash forgets the plan and keeps copied rows. Repairs on the two devices can interleave.

| | States | Transitions |
| --- | ---: | ---: |
| Model | 709 | 3,878 |
| Implementation | 1,165 | 6,277 |

Every transition restores all archives from JSON. The check compares each report's required and allowed revisions, sizes, count, byte total and both heads with values written by hand. Two safety conditions apply to every state.

- A shared row was confirmed by at least one of the devices. Holding the bytes is not enough.
- Private stores never lose a source, and the draft stays queued or is kept with its refusal.

## Forks

A second check compares all 100 pairs of the 10 histories with up to two of three entries. Two entries carry equal bytes. The 25 pairs in which the device has a prefix of the log must succeed, and the other 75 must report `diverged`. Comparing only lengths would accept 48 of those, and comparing only contents 38. The starting state includes a deleted file, a note mentions the revision of a private file, and each device has a draft. Another collection, another starting state and swapped endpoints are refused.

## Counterexamples

| Mistake | Shortest trace found |
| --- | --- |
| Copy any required row the device holds | `plan-a` |
| Copy the whole private store | `plan-a` |
| Allow the bytes of a pending draft | `plan-a` |
| Report only the prefix the device has read | `plan-a` |
| Offer only the files that are live now | `plan-b` |
| Stop at the first unavailable row | `plan-b → copy-1-b` |
| Remove copied rows after a crash | `read-a → plan-a → copy-1-a → crash-a` |

The first two also violate the abstract sharing rule, after `grow → plan-a → copy-1-a → copy-2-a → copy-4-a` and `plan-a → copy-1-a → copy-4-a`.

## Progress

The two devices eventually restore all three versions despite unlimited crashes, under strong fairness of every other step. Rows are tried in order, so this includes one uninterrupted run up to the last row a device must supply. Without a plan from either device, or without `a` reading entry two, an infinite counterexample exists. While `a` is away, `b` still restores version 2. Stopping at the first unavailable row breaks that.

## Limits

- These results cover two devices, two entries and small text contents.
- The copy loop models individual durable inserts. The [SQLite hosts](../test/mixed-repair.mjs) instead commit a device's verified rows together. A crash before commit can undo that entire contribution. Progress in the real host requires each necessary device to finish a transaction. The host tests cover interruption, competing publication, content checks, creation, path checks and command behavior.
- The hosts must copy only `allowed` revisions, verify bytes and size on both sides, and not treat `attachments` as permission.
- Archive checksums and entry hashes detect corruption. They do not authenticate an author. SHA-256 is treated as free of collisions.
- `attachment_v1` descriptors, size limits and damaged rows are not explored.
