import {test} from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from 'mdbase-blood/runtime';
import {loadEngine} from 'mdbase-blood/node';
import {fixture,assertOK,claim,complete} from './runtime-fixture.mjs';

function setup(t,engine,options) {
  const store=new RuntimeStore(':memory:',engine,'lease');
  t.after(()=>store.close());
  const {setup,context,delivery}=fixture(options);
  setup(store);
  const [id]=assertOK(store.step(context,delivery)).run_ids;
  const a=claim(store,context,'alpha',id);
  const first=assertOK(store.step(context,{op:'next',...a})).dispatch;
  const later={...context,now:'2026-07-23T01:00:02Z'};
  const b=claim(store,later,'beta',id);
  const redeliver={op:'redeliver',...b};
  const step=(command,ctx=later)=>store.step(ctx,command);
  return {store,step,a,b,first,later,redeliver};
}
for(const backend of ['native','wasm']) {
  const engine=await loadEngine(backend);

  test(backend+' lease recovery must reauthorize before delivering or accepting an outcome',t=>{
    const {step,a,b,first,later,redeliver,store}=setup(t,engine);
    const before=store.snapshot();
    assert.equal(step(complete(first,a)).error.code,'stale_lease');
    assert.equal(step(complete(first,b)).error.code,'recovery_required');
    assert.equal(step(redeliver,{...later,clients:{...later.clients,local:{}}}).error.code,'provider_unavailable');
    const identity={...later.clients.runner.identity,implementation:'unrecognized'};
    assert.equal(step(redeliver,{...later,clients:{...later.clients,runner:{...later.clients.runner,identity}}}).error.code,'unauthorized');
    assert.deepEqual(store.snapshot(),before);
    const retry=assertOK(step(redeliver));
    assert.equal(retry.redelivery,true);
    assert.deepEqual(retry.dispatch,first);
    assert.equal(step(redeliver).error.code,'attempt_pending');
    assert.equal(step({op:'next',...b}).error.code,'attempt_pending');
    const response=complete(first,b);
    const forged={...response,outcome:{...response.outcome,attempt_id:'other'}};
    assert.equal(step(forged).error.code,'outcome_evidence_mismatch');
    assert.equal(assertOK(step(response)).status,'succeeded');
    assert.equal(store.snapshot().runs[b.run_id].attempts.length,1);
  });

  test(backend+' handler retries allocate fresh attempts and keep the same invocation',t=>{
    const {step,first,b,store}=setup(t,engine);
    const next=assertOK(step({op:'next',...b})).dispatch;
    assert.notEqual(next.attempt_id,first.attempt_id);
    for(const key of ['invocation_id','request_id','input','idempotency_key','contract','provider'])
      assert.deepEqual(next[key],first[key]);
    assert.equal(step(complete(first,b)).error.code,'outcome_evidence_mismatch');
    assert.equal(assertOK(step(complete(next,b))).status,'succeeded');
    assert.deepEqual(store.snapshot().runs[b.run_id].attempts.map(x=>x.outcome.status),['indeterminate','succeeded']);
  });

  for(const cut of ['capabilities','idempotency','cancellation']){
    test(backend+' uncertain effects stay indeterminate after losing '+cut,t=>{
      const {step,b,later,redeliver,store}=setup(t,engine,cut==='idempotency'?{dispatch_idempotency:'none'}:{});
      if(cut==='cancellation')assertOK(step({op:'cancel',run_id:b.run_id}));
      const ctx=cut==='capabilities'?{...later,policy:{}}:later;
      const answer=assertOK(step(redeliver,ctx));
      assert.equal(answer.status,'indeterminate');
      assert.equal(answer.dispatch,undefined);
      assert.equal(store.snapshot().runs[b.run_id].status,'indeterminate');
    });
  }
}
