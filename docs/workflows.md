# Runtime workflows

Run `make workflow-demo` on Linux. The [example](../examples/workflow.mjs) creates a folder with a typed task, updates it with the revision it read and publishes the completed record's revision as a CloudEvent. A workflow evaluates the input to a review action, whose provider writes a second Markdown file. The example repeats publication and execution and counts actual handler calls. It then reopens the folder in the other engine, checks the revision and link, and removes the folder.

## Bind an existing client

For a live application, bind the [portable client](interop.md#portable-client-api) and the workflow API to an engine. The workflow host works in Node or in a browser with a loaded WASM module. An application owns its bridge, authorizer, clients, subscriptions and action handlers. It decides which authenticated events, workflow definitions and grants to supply.

```js
import {createWorkflowRuntime} from 'mdbase-blood/workflow';

async function deliver(engine, hub, client, workflow, event, trigger_id, readPolicy) {
  const runtime = createWorkflowRuntime(engine);
  const policy = await readPolicy();
  const job = {workflow, event, trigger_id, policy, bridge: hub.describe()};
  const admission = await runtime.admitWorkflow(job);
  if (!admission.valid) return admission;
  return runtime.executeRuntimeEvent({...job, client, getPolicy: readPolicy});
}
```

See the [public types](../lib/workflow.d.mts) for all options and results.

- `validateRuntimeRecord(record, type?)` checks one of the ten schemas from `mdbase-runtime` 0.2.1. Without an explicit type it uses the record's `type` field. Use the second argument for collections with a different type key. `getRuntimeRecordSchemas()` returns a copy of the installed schemas.
- `preflightWorkflow(workflow, description, policy)` resolves all triggers and actions, checks capabilities and compiles expressions. It verifies declaration digests and identifies eligible sources and a handler per step. A plan carries the workflow revision and exact contract, implementation and declaration evidence.
- `admitWorkflow(job)` also binds an event to a trigger, checks the publishing identity and validates its payload. Planning and admission take JSON descriptions and perform no effects. An envelope names its source but cannot prove who sent it. The host is responsible for transport authentication and trusted provider registration.
- `executeRuntimeEvent(options)` performs admission itself. Supply the actual `hub.describe()` object and a client from that bridge. The host privately binds the description to live registrations. Disposing and registering the same declaration again cannot inherit its previous permission to handle an action.
- `getPolicy` can fetch current grants before each dispatch, including after an asynchronous invocation observer. If omitted, the host reads `options.policy`. A denied or unreadable policy stops the action. An explicit step selector wins over a policy selection. A new selection never redirects an admitted step. Grants apply to the exact selected version, digest and provider. Any applicable deny overrides an allow. The provider's own bridge authorization still runs.

Use a stable event ID and the same timestamp and payload for duplicate publication. The default action request ID is derived from event, workflow, trigger and step IDs. For multiple sources that can reuse the same event ID, provide a distinct stable `run_id` per source and logical run. A repeat returns the provider's retained receipt only when it supports request deduplication. A non-deduplicating handler refuses a repeat while its request is retained. Retention, process restart and external effects limit these guarantees. The demo's callback checks the original task ID and revision and uses a single create at a fixed path.

## Execution boundary

[Blood](../src/workflow_run.blood) computes each request in order, including nested CEL input templates and references to earlier step outputs. It checks outcome evidence before exposing output to subsequent steps. `run.on_error` supports stop and continue. [Variable dependencies](../src/workflow_vars.blood) use parsed expressions in both portable and durable execution. Cycles fail before any handler runs. During variable construction, a dependency must be a named field or a literal key such as `vars["project"]`. Reading the whole variable map or using a computed key there is refused. A macro's local variable can shadow `vars`.

Like the reference JavaScript executor, this API runs a single event in memory. It refuses `for_each` on an executed step. Use [the durable runtime](testbed.md) for ordered iteration, leases, retries, run idempotency, concurrency and timers. The live executor rejects scheduling options, persistent run policies and timeouts. It counts calls per run and refuses record-count grants because it cannot observe external effects. These APIs are separate and do not automatically persist or resume a live run in SQLite.

## Verification

`make workflow` runs the folder example, checks the installed record schemas and builds the pinned reference packages from a sibling mdbase-spec checkout. It runs the seven unchanged runtime tests on the original packages, on each Blood bridge with the reference runtime, and on both complete Blood adapters. The [test driver](../scripts/workflow-tests.mjs) checks which Blood operations ran and type-checks the return values against the original TypeScript interfaces. The [independent replay](../scripts/workflow-compare.mjs) compares plans, admissions, execution results, selected diagnostic codes and provider invocations.

One policy difference is deliberate. If a step requests `^1.0.0` and resolves to `1.3.0`, an action grant for `1.0.0` alone is insufficient. The reference checks overlap of ranges and accepts that combination. Blood checks the selected contract. The replay exercises both decisions. Diagnostic text and schema detail objects may differ from Ajv. The [host tests](../test/workflow.test.mjs) also exercise provider turnover, asynchronous authorization, modified descriptions, quotas and stale outcomes.
