// Upstream runtime cases describe scenarios, not single calls. Drive a real
// SQLite store, restart it, and return observations from the public protocol.
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { RuntimeStore } from '../lib/runtime.mjs';
import { fixture, assertOK, engineFor, claim, complete } from '../test/runtime-fixture.mjs';

const { op, data } = JSON.parse(readFileSync(0,'utf8'));
const backend = process.argv[2];
const engine = await engineFor(backend);
const dir = mkdtempSync((process.env.MDBASE_TEST_DIR || 'build') + '/workflows-');
const file = dir + '/store.db';
const scope = 'sample';
const { workflow, context, delivery, setup } = fixture(data);
const open = () => new RuntimeStore(file, engine, scope);
let store = open();
const step = command => store.step(context, command);
const journal = () => Object.values(store.snapshot().journal);
const runs = () => Object.values(store.snapshot().runs);
const restart = () => { store.close(); store = open(); };
const dispatch = creds => assertOK(step({op:'next', ...creds}));
const trace = [];

function crash(input, code) {
  const child = spawnSync(process.execPath, ['--no-warnings',fileURLToPath(new URL('../test/runtime-crash.mjs',import.meta.url))], {
    input: JSON.stringify({ point:data.failpoint, backend, file, scope, context, ...input })
  });
  assert.equal(child.status, code, child.stderr?.toString());
}

async function race() {
  const workerCount = data.workers;
  assert.equal(data.duplicate_event_deliveries, workerCount);
  const barrier = new SharedArrayBuffer(4);
  const gate = new Int32Array(barrier);
  let waiting = 0;
  const jobs = Array.from({length:workerCount}, (_, index) => new Promise((resolve,reject) => {
    const commands = [{ worker:'worker-' + index, delivery }];
    const workerData = {backend, file, scope, context, barrier, commands};
    const thread = new Worker(new URL('../test/runtime-worker.mjs',import.meta.url), { workerData });
    let result;
    thread.on('error',reject);
    thread.on('message', msg => {
      if (msg !== 'ready') result = msg;
      else if (++waiting === workerCount) {
        Atomics.store(gate,0,1);
        Atomics.notify(gate,0);
      }
    });
    thread.on('exit', code => code || !result ? reject(new Error('Worker exited ' + code)) : resolve(result));
  }));
  const done = await Promise.allSettled(jobs);
  for (const row of done) if (row.status === 'rejected') throw row.reason;
  const results = done.flatMap(r => r.value);
  assert.equal(results.filter(r => !r.event.duplicate).length, 1);
  assert.equal(new Set(results.map(r => r.event.cursor)).size, 1);
  return {event_count:journal().length,run_count:runs().length,concurrent_dispatches:results.filter(r => r.dispatch).length};
}

function registry() {
  const path = '.reference/runtime/conformance/spec/standard-packs/mdbase-runtime/0.2.0/';
  const resources = {};
  for (const name of readdirSync(path,{recursive:true}).sort()) {
    if (/\.(md|json|yaml)$/.test(name) && name.includes('/')) resources[name] = readFileSync(path + name,'utf8');
  }
  return resources;
}

function probe() {
  const row = step({ op:'preflight', workflow, client:'runner', source_id:'src' });
  if (!row.valid) return {valid:false,diagnostics:row.diagnostics ?? [row.error]};
  const { plan } = row;
  trace.push(plan);
  const { providers, sources } = store.snapshot().bridge;
  const pinned = ok => ok ? 'pinned' : 'unresolved';
  const exact = ref => /^sha256:[0-9a-f]{64}$/.test(ref.digest) && /^\d+\.\d+\.\d+$/.test(ref.version);
  const p = plan.steps[0];
  assert.deepEqual(plan.event,sources.src.contract);
  assert.deepEqual(p.contract,providers[p.provider_declaration.id].contract);
  return {valid:true,plan:{
    contract_digests:pinned(exact(plan.event) && plan.steps.every(s=>exact(s.contract))),
    source_declaration_digest:pinned(plan.source_declaration_digest && plan.source_declaration_digest === sources.src.digest),
    provider_declaration_digest:pinned(p.provider_declaration_digest && p.provider_declaration_digest === providers[p.provider_declaration.id].digest),
    handler_id:pinned(p.handler_id && p.handler_id === providers[p.provider_declaration.id].handler_id)
  }};
}

function recover() {
  const first = claim(store,context);
  const action = dispatch(first).dispatch;
  assert.ok(action);
  trace.push(action);
  store.close();
  crash({id:action.invocation_id, value:action.input.value},78);
  store = open();
  assert.equal(runs()[0].pending.attempt_id, action.attempt_id);
  if (data.expire_lease) context.now = '2026-07-23T01:00:02Z';
  const second = claim(store,context,'worker-2');
  assert.notEqual(second.token,first.token);
  assert.equal(step(complete(action,first)).error.code,'stale_lease');
  const attempt = dispatch(second);
  trace.push(attempt);
  let status = attempt.status;
  const db = new DatabaseSync(file);
  try {
    const retry = attempt.dispatch;
    if (retry) {
      assert.notEqual(retry.attempt_id, action.attempt_id);
      db.prepare('INSERT OR IGNORE INTO effect VALUES (?,?)').run(retry.invocation_id,retry.input.value);
      status = assertOK(step(complete(retry,second))).status;
    }
    const effects = db.prepare('SELECT * FROM effect').all();
    assert.equal(effects[0].value,action.input.value);
    return {status,logical_effects:effects.length,dispatches:1+Number(!!retry),same_invocation_id:action.invocation_id === retry?.invocation_id};
  } finally { db.close(); }
}


async function scenario() {
  if (op === 'runtime_validate_record') {
    context.resources = registry();
    const validate = value => step({op:'validate_record',value});
    trace.push(assertOK(validate(workflow)));
    const row = validate(data.value);
    return {valid:row.valid, diagnostics:row.diagnostics ?? [row.error]};
  }
  setup(store);
  if (op === 'runtime_race_workers') return race();
  if (op === 'runtime_preflight_workflow' || op === 'runtime_admit_workflow') return probe();
  if (op === 'runtime_fire_timer') {
    for (const generation of data.generations) {
      assertOK(step({op:'schedule',timer_id:data.timer_id,source_id:'clock',client:'source',...generation,data:{}}));
    }
    assert.equal(assertOK(step({op:'tick'})).fired.length,0);
    restart();
    context.now = data.restart_at;
    for(let i = 0; i < data.scheduler_polls; i++) trace.push(assertOK(step({op:'tick'})));
    const {event} = journal()[0];
    return {event_type:event.type,fired_generation:event.data.generation,logical_events:journal().length,
            missed_run_policy:store.snapshot().timers[data.timer_id].missed_run_policy};
  }
  if (op === 'runtime_admit_event') {
    store.close();
    crash({delivery},77);
    store = open();
    const before_retry = {event_visible:journal().length > 0,runs_visible:runs().map(r=>r.id)};
    if (data.retry_after_restart) trace.push(assertOK(step(delivery)));
    return {before_retry,after_retry:{cursor:store.snapshot().cursor,event_count:journal().length,
            admitted_workflows:runs().map(r=>r.workflow)}};
  }
  const admitted = assertOK(step(delivery));
  trace.push(admitted);
  if (op === 'runtime_prune_journal') {
    assertOK(step({op:'prune',through:data.prune_through}));
    assert.equal(journal().length,0);
    restart();
    context.now = '2026-07-23T01:00:02Z';
    const duplicate = assertOK(step(delivery));
    const read = step({op:'read_journal',after:data.read_after});
    return {duplicate:duplicate.duplicate,original_cursor:duplicate.cursor,reset_required:read.reset_required,retained_after:read.retained_after};
  }
  if (op === 'runtime_recover_dispatch') return recover();
  if (op === 'runtime_transition_run') {
    const [run_id] = admitted.run_ids;
    const accepted = [], rejected = [];
    let credentials, outcome;
    for (const transition of data.transitions) {
      const [from, to] = transition;
      assert.equal(runs()[0].status,from);
      let row;
      if (to === 'running') {
        row = step({op:'claim',run_id,worker:'one'});
        if (row.valid) credentials = {run_id,worker:'one',token:row.lease.token};
      } else if (to === 'succeeded') {
        outcome = complete(dispatch(credentials).dispatch, credentials);
        row = step(outcome);
      } else throw new Error('unhandled transition');
      if (row.valid) {
        assert.equal(runs()[0].status,to);
        accepted.push(transition);
      } else rejected.push({transition,code:row.error.code});
    }
    if (data.stale_lease_commit) {
      const stale = step(outcome);
      if (!stale.valid) rejected.push({stale_lease_commit:true,code:stale.error.code});
    }
    return {accepted,rejected};
  }
  if (op === 'runtime_execute_event') {
    if (data.change_policy_before_dispatch === 'deny') context.policy.runner.actions = [];
    const credentials = claim(store,context);
    const dispatched_items = [];
    let row;
    for (let i = 0; i <= (data.items?.length ?? 1); i++) {
      row = dispatch(credentials);
      trace.push(row);
      if (!row.dispatch) break;
      dispatched_items.push(row.dispatch.input.value);
      row = assertOK(step(complete(row.dispatch,credentials)));
      if (row.status !== 'running') break;
    }
    const order = JSON.stringify(data.items) === JSON.stringify(dispatched_items);
    return {status:row.status,dispatched_items,dispatch_order:order?'document':'other',
            provider_calls:dispatched_items.length,error_code:row.error?.code};
  }
  throw new Error('Unknown operation ' + op);
}

try {
  const actual = await scenario();
  console.log(JSON.stringify({results:[actual],trace}));
} finally {
  store.close();
  rmSync(dir,{recursive:true,force:true});
}

