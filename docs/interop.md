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
