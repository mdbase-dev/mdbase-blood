# In-process events and actions

Run `make fieldwork` after setup. [The example](../examples/fieldwork.mjs) edits an isolated collection through the public API. One application completes `Tasks/Print maps.md`. Its CloudEvent reaches a second client that requests a review. A third client creates a typed task with a link back to the original. Replaying the event creates no further work. The native and WASM engines run the same example.

## Host

```js
import {loadEngine} from 'mdbase-blood/node';
import {InteropBridge} from 'mdbase-blood/interop';
import {identity, completed, review, fieldwork} from './examples/fieldwork.mjs';

const engine = await loadEngine('wasm');
const app = fieldwork(engine);
const bridge = new InteropBridge(engine, {scope: 'survey'});
const source = bridge.connect('survey', {
  identity: identity('survey'),
  allow: {register_contract: true, register_source: [completed.id], publish: [completed.id]},
});
const worker = bridge.connect('worker', {
  identity: identity('worker'), allow: {subscribe: [completed.id], invoke: [review.id]},
});
const provider = bridge.connect('reviews', {
  identity: identity('reviews'), allow: {register_contract: true, register_provider: [review.id]},
});

const feed = source.source(completed, {source: 'urn:survey:tasks'});
const service = provider.provide(review, app.followup, {idempotency: 'request'});
worker.subscribe(feed.contract, async event => {
  const {task, title} = event.data;
  const outcome = await worker.invoke(service.contract, {task, title}, {
    request_id: event.id, idempotency_key: event.id,
  });
  if (outcome.status !== 'succeeded') throw Error(outcome.status);
  console.log(outcome.output.path);
});
const change = app.complete();
console.log(await source.publish(feed.id, change, {id: change.revision}));
provider.dispose();
worker.dispose();
source.dispose();
```

The bridge module can also use `wasmEngine` from the browser entry point. The sample's initial file reads use Node. See [the declarations](../lib/interop.d.mts) for the full API.

The trusted host controls the engine, scope, clock, identities and grants. Pass each application only its client handle. A role can allow all contract IDs or a list of exact IDs. Missing roles deny access. Treat code in the same JavaScript realm as trusted. This API supplies no sandbox, network authentication or remote authorization. Use unique client names for the lifetime of the bridge.

## Semantics

- Blood owns contract digests, schema validation, version selection, routing, admission, cancellation and completion. Passing an artifact to `source`, `subscribe` or `provide` groups registration with that declaration. Both must succeed. `register` also accepts explicit batches.
- `publish` admits one event and awaits subscriber callbacks. Each receives its own copy. The sender gets individual delivery statuses. A failed callback does not roll back admission. Retrying the same publication ID and data does not trigger another delivery. Use a durable workflow if a failure must be recovered.
- `invoke` throws `InteropError` for rejected admission. Inspect `status` on the resolved outcome, even when the promise fulfilled. An exception during provider execution can mean that an effect happened. The bridge records an indeterminate outcome in that case. A schema-invalid output fails the invocation.
- An identical request ID and intent join an active call or replay a completed outcome. Changing intent with that ID is rejected. Providers own the idempotency of external effects. A cooperative provider can observe `signal` in its second argument. Disposing either side abandons unresolved requests and signals the provider. Late responses cannot overwrite those outcomes.
- The replay tables live in memory until the bridge is discarded. Use this bridge for bounded sessions. For durable execution the lower-level `mdbase-blood/runtime` store commits dispatch state in SQLite before any effect can run.

## Portable client API

For an application that expects the v0.1 `InteropClient` from `@callumalpass/mdbase-interop`, bind the [portable facade](../lib/profile.d.mts) to one engine. The factory keeps WASM initialization explicit. Pass a client to the application, and retain control of the engine, the authorization hook and the bridge.

```js
import {loadEngine} from 'mdbase-blood/node';
import {createInteropProfile} from 'mdbase-blood/interop';
import {identity, completed} from './examples/fieldwork.mjs';

const {InMemoryInteropBridge} = createInteropProfile(await loadEngine('wasm'));
const policy = {survey:['register_event_source','publish_event'], reviews:['subscribe_event']};
const hub = new InMemoryInteropBridge({
  authorize: ({principal, operation, contract}) =>
    contract?.id === completed.id && policy[principal.application]?.includes(operation) === true,
});
const survey = hub.connect(identity('survey'));
const reviews = hub.connect(identity('reviews'));
const subscription = await reviews.subscribeEvents(
  {contract:{id:completed.id, version:'^1.0.0'}}, event => console.log(event.data)
);
const source = await survey.registerEventSource({
  declaration_id:'events', contracts:[{contract:completed}],
});
const result = await survey.publishEvent({
  contract:source.declaration.contracts[0].resolved,
  data:{task:'Tasks/Print maps.md', title:'Print maps', revision:'42'},
});
console.log(result.deliveries);
await subscription.dispose();
await hub.dispose();
```

A registration atomically mounts a group of handlers or contracts. Subscribers may register first. The host checks policy again for each event delivery. The bridge selects the highest available version of an action satisfying the request, authorizes providers at that version, then requires a unique result. A registration that disappeared during an asynchronous permission check cannot be replaced by a new instance under the same declaration ID. Blood pins the selected digest and validates handler output. An `ActionHandlerError` can supply a portable failure including schema-checked details. Unexpected exceptions are visible only to the host diagnostic sink.

For this facade, request IDs belong to one client across the bridge. Live duplicates share an outcome only with request deduplication enabled. The defaults retain 1,000 recent events and 1,000 completed requests. Completed results expire after the provider's `retention_seconds`, defaulting to 300. Never assume that an evicted or expired ID prevents a second external effect. `cancelAction` requests cooperative cancellation and waits for the handler. Unloading a caller or provider resolves unresolved work as `outcome_indeterminate` even when a handler ignores its signal.

The transport is ephemeral and passes JSON-compatible values within one process or realm. The adapter uses the [engine's schema vocabulary](schema.md), inline schemas and the portable SemVer range grammar. It refuses unsafe JavaScript integers and malformed JSON inputs. It does not supply AJV, remote delivery, a durable queue or a replacement for every package export. Transport flags describe host capabilities. Declaring a capability does not implement it.

Run `make interop` with a sibling mdbase-spec checkout and npm access for the first dependency install. This runs the [unmodified package tests](../scripts/interop-tests.mjs), compiles with the upstream client, options and description types, and [compares full traces and contract references](../scripts/interop-compare.mjs). The local regression suite needs no reference checkout.
