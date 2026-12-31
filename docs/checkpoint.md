# Where the Blood port paused on 31 December 2026

The working source on `main` uses Blood 0.0.28. Code checkpoint `3722c2f` keeps the grouped file journal and full outside-edit checks. Rebuild from source with `make setup` and `make all native-library data-cli`. Local archives and browser demos may represent earlier builds. Use disposable copies for writes.

## Best place to resume

Start with [Blood planning in Connect](connect-planner.md). Connect still owns storage, history and recovery. This combination matched all 2,303 operations in the [comparison](verification.md). Standalone Blood matched 2,301, including every application operation. The two differences concern the accepted view after a rejected schema change. Neither result establishes production sync compatibility.

The [SDK study](folder-performance.md#notification-checks-in-an-sdk-client) includes end-to-end opens, queries and saves on the same 10,000-note fixture. Standalone Blood opened quickly, but first-page work matters, and full-folder save checks remain expensive. The Linux notification shortcut has blind spots. Keep it opt-in. The later [journal change](recovery.md) cut system calls. Its effect on end-to-end time remains unmeasured.

The full paired upstream run at `1a7a43b` passed 489 cases on native and Wasm. The journal change received targeted interruption and recovery tests. See the [bounded models](models.md), [compiler comparison](compiler-upgrade.md), [client checks](clients.md) and [offline workspace](workspace.md) for scope and limits.

## Parked experiment

Local branch `experiment/sqlite-publication` at `05f72d7` contains the opt-in SQLite decision for eligible single-note saves. Its final targeted runs passed 23 recovery cases, 62 SDK checks and 32 Linux ordering checks. These are process and syscall tests. Actual power loss was not tested.

The direct model replay (`make models-publication`) and comparative benchmark drivers are unfinished. Check the state export and the replay first. Run the full conformance and binding suites, then alternate the old journal, the grouped journal, the SQLite mode and stock Connect under comparable load before drawing conclusions. No speedup is claimed for SQLite mode.
