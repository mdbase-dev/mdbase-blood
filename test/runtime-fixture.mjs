import { readFileSync } from 'node:fs';
import { wasmEngine } from '../lib/engine.mjs';
import { nativeEngine } from '../lib/native.mjs';
import assert from 'node:assert/strict';

export async function engineFor(backend) {
  if (backend === 'wasm') return wasmEngine(readFileSync(new URL('../build/mdbase.wasm', import.meta.url)));
  if (backend !== 'dev' && backend !== 'mdbase') throw new Error('Unknown backend');
  return nativeEngine(new URL('../build/' + backend, import.meta.url));
}

function client(application, ...roles) {
  const identity = { application, implementation: application + '.local', version: '1.0.0' };
  return { identity, allow: Object.fromEntries(roles.map(r => [r, true])) };
}

export function assertOK(result) {
  assert.equal(result.valid, true, JSON.stringify(result).slice(0, 1050));
  return result;
}

const schema = properties => ({
  dialect: 'json-schema-2020-12', value: { type: 'object', required: Object.keys(properties), properties }
});
const text = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };

export function fixture(opts = {}) {
  const providers = opts.eligible_providers ?? ['local'];
  const clients = {
    setup: client('setup', 'register_contract'),
    source: client('events', 'register_source', 'publish'),
    runner: client('worker', 'subscribe', 'invoke'),
  };
  const event = opts.workflow_requirements?.event ?? { id: 'local.changed', version: '^1.0.0' };
  const action = opts.workflow_requirements?.action ?? { id: 'local.echo', version: '^1.0.0' };
  const effect = opts.dispatch_idempotency ?? 'invocation_id';
  const artifacts = [
    { kind: 'mdbase.contract', contract_type: 'event', id: event.id, version: event.version.replace(/^\^/, ''),
      data_schema: schema({ items: { type: 'array', items: text } }) },
    { kind: 'mdbase.contract', contract_type: 'action', id: action.id, version: action.version.replace(/^\^/, ''),
      input_schema: schema({ value: text }), output_schema: schema({ result: text }),
      behavior: { idempotency: 'optional', cancellation: 'cooperative' } },
    { kind: 'mdbase.contract', contract_type: 'event', id: 'timer.fired', version: '1.0.0',
      data_schema: schema({ timer_id: text, generation: positive, scheduled_for: text, fired_at: text,
                            late_by_ms: { type: 'integer' }, data: {} }) }
  ];
  const declarations = [
    { op: 'register_contracts', client: 'setup', artifacts },
    { op: 'register_source', client: 'source', id: 'src', contract: event, source: 'urn:local:events' },
    { op: 'register_source', client: 'source', id: 'clock', contract: {id:'timer.fired', version:'1.0.0'}, source: 'urn:local:timer' }
  ];
  for (const id of providers) {
    clients[id] = client(id, 'register_provider');
    declarations.push({ op: 'register_provider', client: id, id, handler_id: id + '.echo', contract: action,
                        idempotency: effect === 'invocation_id' ? 'request' : 'none', cancellation: 'cooperative' });
  }
  const policy = { runner: { actions: opts.capability_policy === 'deny' ? [] : [action.id] } };
  const context = { clients, now: '2026-07-23T01:00:00Z', policy, capabilities: ['durable_cursor'] };
  const step = { id: 'echo', action, for_each: { items: { $expr: 'event.data.items' }, as: 'word' },
                 input: {value: { $expr: 'word' }} };
  if (opts.explicit_selection) step.provider = { application: opts.explicit_selection };
  const workflow = { type: 'runtime_workflow', id: 'example.workflow', version: '1.0.0', name: 'Echo',
                     enabled: true, triggers: [{id:'trigger', event}], steps: [step],
                     run: { concurrency: opts.concurrency ?? {policy: 'queue'}, limits: {max_items: opts.max_items ?? 10} } };
  const delivery = {
    op: 'admit_event', client: 'runner',
    publication: {client: 'source', source_id: 'src', id: opts.event_id ?? opts.deliver_event ?? 'evt',
                  data: {items: opts.items ?? ['alpha']}},
    workflows: (opts.workflows ?? [workflow.id]).map(id => ({ ...workflow, id }))
  };
  function setup(store) {
    return store.atomic(context, apply => declarations.map(command => assertOK(apply({ op: 'bridge', command }))));
  }
  return { context, workflow, setup, delivery };
}

export function claim(store, context, worker = 'worker-1', run_id) {
  const row = assertOK(store.step(context, {op:'claim', worker, run_id, lease_ms:1000}));
  return {worker, token: row.lease.token, run_id: row.run_id};
}

export function complete(dispatch, credentials, output = { result: dispatch.input.value }) {
  const { request_id, invocation_id, attempt_id, contract, provider, declaration_digest, handler_id } = dispatch;
  return { op:'complete', ...credentials, provider_client:dispatch.provider_client, outcome:{
    request_id, invocation_id, attempt_id, contract, provider, declaration_digest, handler_id, status:'succeeded', output
  }};
}

