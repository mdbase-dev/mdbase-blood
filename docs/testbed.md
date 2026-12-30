# mdbase testbed 0.1

```sh
MDBASE_SPEC=../mdbase-spec make testbed
node scripts/testbed-run.mjs --verify
```

`make testbed` extracts the [official Node runner](https://github.com/mdbase-dev/mdbase-spec/tree/5b01afa9e0c720e9bf5c57b60c5fd803cf423924/packages/testbed) from the same commit as the [standalone suite](verification.md). It installs only the runner's pinned runtime dependencies in the extracted reference tree and checks that its copy of the scenario and fixture files agrees with the original suite. A first install needs npm access or a populated cache. Application libraries have no npm dependencies.

The upstream runner launches the adapter in a new process for every scenario, validates protocol messages against JSON Schema, compares the entire entry list with the scenario and produces a portable evidence record. The adapter passes only operation, parameters and fixtures to each implementation. [Additional tests](../test/testbed.test.mjs) change request IDs, contract IDs, consumers and schema constraints, and make reading expected entries throw. A broken output schema must cause the positive scenario to fail.

The report at `build/testbed.json` contains both unmodified evidence objects under `targets.<backend>.evidence`, transcripts and the digests of the testbed inputs, executable, WASM module and host adapters. The wrapper fails on an omitted scenario or a disagreement between engines. The second command is offline. It checks these local files and digests. Only a fresh run tests against the external reference suite. A hash does not sign or authenticate the report.

## Observed behavior

All 16 scenarios passed under both `native` and `wasm`. This is 16 unique scenarios exercised twice.

| Profile | Cases | What the adapter does |
| --- | ---: | --- |
| Data contracts | 2 | Loads real types, records and contracts. Reads views independently and compares the selected required fields. An optional category on the summary view remains available in the full projection. |
| Event and action interoperability 0.1 | 11 | Registers scoped clients with [the application API](interop.md). Delivers real events and invokes providers. Observes output validation, ambiguous and missing providers, client disposal, duplicate requests, payload rejection, authorization and digest conflicts. |
| Runtime 0.2 | 3 | Commits run and dispatch state through Blood and SQLite. Compares pinned contracts, source and provider declarations, policy decisions and durable outcomes across processes or independent connections. |

The application workflow runs [the fieldwork example](../examples/fieldwork.mjs). It completes a survey task and writes a linked review task. A detached copy of the admitted state with the required capability removed must refuse dispatch. The real run executes once with the grant, and a second SQLite connection reads back the attempt. This scenario persists the workflow state. The example collection is in memory.

## Leases and effects

The competing worker case orders two independent SQLite connections deterministically. A second claim loses until the first lease expires. The old owner's attempted commit fails with `stale_lease` without changing the database. A new handler attempt gets a fresh attempt ID on the same invocation. Separate process contention checks run in `make conformance`.

The crash case has a worker commit a dispatch, then deliver it to an independent SQLite provider. The provider stores the annotation and response in a single transaction. The worker sends itself `SIGKILL` before the outcome reaches the run database. A replacement worker acquires an expired lease using the injected clock and asks the binding for the original outcome. The provider records a second delivery, checks the entire original request and returns the saved response. Its annotation table must still contain one effect.

Two recovery commands deliberately support different provider behavior.

- `redeliver` asks a request-idempotent binding to retrieve the original outcome. It preserves all three identities. Use only a binding that can recognize that exact request and avoid rerunning its handler.
- `next` authorizes another concrete handler attempt with a new attempt ID. A request-idempotent provider must deduplicate logical effects by invocation or the binding's agreed key.

The replacement lease must choose a recovery path before completing an existing intent. Both paths check current rights. If replay is unsafe after dispatch, including a non-idempotent action, the run can terminate as indeterminate. Durable intent does not guarantee exactly-once effects in an arbitrary external system. See [runtime recovery](https://github.com/mdbase-dev/mdbase-spec/blob/5b01afa9e0c720e9bf5c57b60c5fd803cf423924/runtime/0.2.md#idempotency-and-crash-recovery) and [attempt identity](https://github.com/mdbase-dev/mdbase-spec/blob/5b01afa9e0c720e9bf5c57b60c5fd803cf423924/interop/0.1.md#83-invocation).
