import {strict as assert} from 'node:assert';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {loadEngine} from 'mdbase-blood/node';
import {RuntimeStore} from 'mdbase-blood/runtime';
import {completed,review,fieldwork,identity,policy,workflow} from '../examples/fieldwork.mjs';
import {exact,exactEvent} from './testbed-interop.mjs';
import {assertOK,claim,complete} from '../test/runtime-fixture.mjs';

const clock='2026-12-24T04:05:06.000Z';
const expire=ctx=>({...ctx,now:new Date(Date.parse(ctx.now)+2000).toISOString()});
const client=(id,...roles)=>({identity:identity(id),allow:Object.fromEntries(roles.map(k=>[k,true]))});
const open=(dir,engine)=>new RuntimeStore(dir+'/runtime.sqlite',engine,'testbed');

function composition(store,defs) {
  const {event,action,workflow,policy}=defs;
  assert.equal(policy.type,'runtime_policy');
  assert.equal(policy.enabled,true);
  const executor=policy.executors.default;
  const authority=policy.grants.filter(g=>g.mode==='allow').map(g=>g.capability);
  const clients={
    catalog:client('catalog','register_contract'),
    source:client('source','register_source','publish'),
    provider:client('provider','register_provider'),
    [executor]:client(executor,'invoke','subscribe'),
  };
  const context={clients,now:clock,policy:{[executor]:{actions:[action.id],capabilities:authority}}};
  const preflight={op:'preflight',client:executor,workflow,source_id:'feed'};
  const plan=store.atomic(context,apply=>{
    const declare=command=>assertOK(apply({op:'bridge',command}));
    declare({op:'register_contracts',client:'catalog',artifacts:[event,action]});
    declare({op:'register_source',client:'source',id:'feed',contract:workflow.triggers[0].event,source:'urn:mdbase:feed'});
    declare({op:'register_provider',client:'provider',id:'service',handler_id:'handler.'+action.id,
      contract:workflow.steps[0].action,idempotency:'request',cancellation:'cooperative'});
    return assertOK(apply(preflight)).plan;
  });
  const {sources:{feed},providers:{service}}=store.snapshot().bridge;
  const bindings=step=>same(step.contract,service.contract)&&step.provider_declaration_digest===service.digest&&
    step.handler_id===service.handler_id&&same(step.provider_declaration,service);
  const pinned=p=>same(p,plan)&&same(p.event,feed.contract)&&p.source_declaration_digest===feed.digest&&p.steps.every(bindings);
  const verified=exact(plan.event)&&plan.event.id===event.id&&exact(plan.steps[0].contract)&&plan.steps[0].contract.id===action.id;
  assert.ok(verified&&pinned(plan));
  const admit=(id,data)=>assertOK(store.step(context,{op:'admit_event',client:executor,workflows:[workflow],
    publication:{id,client:'source',source_id:'feed',data}}));
  return {context,plan,pinned,verified,admit,executor};
}

function application({engine,record},dir,store){
  const {context,plan,pinned,verified,admit,executor}=composition(store,{event:completed,action:review,workflow,policy});
  const host=fieldwork(engine);
  record('arrange','application-runtime','catalog.compose',{contracts_verified:verified,executor_selected:plan.client===executor});
  const data=host.complete();
  const {run_ids,cursor}=admit(data.revision,data);
  const row=store.snapshot().journal[cursor];
  assert.deepEqual(row.event.data,data);
  record('act','event-source','event.publish',{exact_contract:exactEvent(row.event,plan.event)});
  record('act','application-runtime','event.admit',{runs:run_ids.length});
  const lease=claim(store,context,'owner',run_ids[0]);
  // Remove the grant after admission and prove that dispatch rechecks it.
  // The probe runs on a detached copy. It cannot mutate the durable run.
  const blocked=engine({...context,op:'runtime',scope:'testbed',state:store.snapshot(),
    policy:{[executor]:{...context.policy[executor],capabilities:[]}},command:{op:'next',...lease}});
  assert.equal(blocked.status,'failed');
  assert.equal(blocked.dispatch,undefined);
  const {dispatch}=assertOK(store.step(context,{op:'next',...lease}));
  assert.deepEqual(dispatch.contract,plan.steps[0].contract);
  const effects=[];
  const output=host.followup(dispatch.input);
  effects.push(output);
  assert.equal(host.db.read(output.path).revision,output.revision);
  const result=assertOK(store.step(context,complete(dispatch,lease,output)));
  assert.equal(result.status,'succeeded');
  record('act','action-provider','action.dispatch',{
    authorization_checked:blocked.error?.code==='capability_denied',provider_calls:effects.length,
  });
  const reboot=open(dir,engine);
  try{
    const run=reboot.snapshot().runs[lease.run_id];
    assert.equal(run.attempts.length,1);
    assert.deepEqual(run.attempts[0].outcome.output,output);
    record('observe','runtime-store','run.inspect',{exact_bindings:pinned(run.plan)&&
      same(run.attempts[0].invocation,dispatch),status:run.status});
  }finally{reboot.close();}
}

// The binding has its own transaction and database. A transport retry
// retrieves the exact first response without re-entering the handler.
function binding(dir,operation){
  const db=new DatabaseSync(dir+'/provider.sqlite');
  try{
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS deliveries(request TEXT NOT NULL) STRICT; '+
      'CREATE TABLE IF NOT EXISTS annotations(id TEXT PRIMARY KEY,request TEXT NOT NULL,record_id TEXT NOT NULL,label TEXT NOT NULL,response TEXT NOT NULL) STRICT');
    return operation(db);
  }finally{db.close();}
}
function deliver(dir,dispatch){
  return binding(dir,db=>{
    db.exec('BEGIN IMMEDIATE');
    const request=JSON.stringify(dispatch);
    db.prepare('INSERT INTO deliveries VALUES (?)').run(request);
    const {invocation_id:id,input:{record_id,label}}=dispatch;
    const existing=db.prepare('SELECT request,response FROM annotations WHERE id=?').get(id);
    let response;
    if(existing){
      assert.deepEqual(JSON.parse(existing.request),dispatch);
      response=JSON.parse(existing.response);
    }else{
      response={record_id,applied:true};
      db.prepare('INSERT INTO annotations VALUES (?,?,?,?,?)').run(id,request,record_id,label,JSON.stringify(response));
    }
    db.exec('COMMIT');
    return response;
  });
}
const observed=dir=>binding(dir,db=>({
  deliveries:db.prepare('SELECT request FROM deliveries ORDER BY rowid').all().map(row=>JSON.parse(row.request)),
  effects:db.prepare('SELECT * FROM annotations').all(),
}));

function recovery({backend,engine,parameters:p,record},dir,store,context,run_id){
  assert.equal(p.failpoint,'after_provider_effect_before_result_commit');
  assert.equal(p.expire_lease,true);
  const child=spawnSync(process.execPath,['--no-warnings',fileURLToPath(import.meta.url),'effect'],{
    input:JSON.stringify({dir,backend,context,run_id}),encoding:'utf8',timeout:10000,
  });
  if(child.error)throw child.error;
  assert.equal(child.signal,'SIGKILL',child.stderr);
  const {effects,deliveries:[prior]}=observed(dir);
  const interrupted=store.snapshot().runs[run_id];
  assert.deepEqual(interrupted.pending,prior);
  assert.equal(interrupted.status,'running');
  assert.equal(interrupted.attempts.length,0);
  record('act',interrupted.lease.owner,'action.dispatch',{provider_effects:effects.length},'indeterminate');

  const second=open(dir,engine);
  try{
    const later=expire(context);
    const credentials=claim(second,later,'worker-beta',run_id);
    const answer=assertOK(second.step(later,{op:'redeliver',...credentials}));
    assert.ok(answer.redelivery);
    const output=deliver(dir,answer.dispatch);
    const measured=observed(dir);
    const [a,b]=measured.deliveries;
    record('recover',credentials.worker,'lease.recover',{
      same_attempt_id:a.attempt_id===b.attempt_id,same_invocation_id:a.invocation_id===b.invocation_id});
    assertOK(second.step(later,complete(answer.dispatch,credentials,output)));
    const finished=store.snapshot().runs[run_id];
    assert.deepEqual(finished.attempts[0].invocation,prior);
    record('observe','runtime-store','run.inspect',{
      dispatches:measured.deliveries.length,logical_effects:measured.effects.length,status:finished.status,
    });
  }finally{second.close();}
}

function competition({engine,record,parameters:p},dir,store,context,run_id){
  const [alpha,beta]=p.workers;
  const contender=open(dir,engine);
  try{
    const first=claim(store,context,alpha,run_id);
    const {dispatch}=assertOK(store.step(context,{op:'next',...first}));
    const active=Object.values(store.snapshot().runs).filter(r=>r.lease?.owner===alpha);
    record('act',alpha,'run.claim',{claims:active.length});
    const lost=contender.step(context,{op:'claim',worker:beta,run_id});
    assert.equal(lost.error.code,'no_work');
    record('act',beta,'run.claim',{claims:Number(lost.valid)},'skipped');
    const later=expire(context);
    const second=claim(contender,later,beta,run_id);
    assert.notEqual(first.token,second.token);
    const before=store.snapshot();
    const response={record_id:dispatch.input.record_id,applied:true};
    const stale=store.step(later,complete(dispatch,first,response));
    assert.equal(stale.valid,false);
    assert.deepEqual(store.snapshot(),before);
    record('recover',alpha,'run.commit',{code:stale.error.code},'rejected');
    const fresh=assertOK(contender.step(later,{op:'next',...second})).dispatch;
    assert.notEqual(fresh.attempt_id,dispatch.attempt_id);
    assert.equal(fresh.invocation_id,dispatch.invocation_id);
    assertOK(contender.step(later,complete(fresh,second,deliver(dir,fresh))));
    const runs=Object.values(store.snapshot().runs);
    assert.equal(runs[0].status,'succeeded');
    record('observe','runtime-store','run.inspect',{
      concurrent_claims:active.length+Number(lost.valid),runs:runs.length,winner:before.runs[run_id].lease.owner,
    });
  }finally{contender.close();}
}

export function runtime(ctx) {
  const {fixtures,operation,parameters:p,engine,record}=ctx;
  const dir=mkdtempSync('build/testbed-runtime-');
  const store=open(dir,engine);
  try{
    if(operation==='runtime.application-execution')return application(ctx,dir,store);
    const {context,admit}=composition(store,{
      event:fixtures['contract.record-changed'].value,action:fixtures['contract.record-annotate'].value,
      workflow:fixtures['workflow.annotate-changed'].value,policy:fixtures['policy.allow-record-write'].value,
    });
    const {run_ids,cursor}=admit(p.event_id,{record_id:'fieldwork-1',revision:2});
    const {event}=store.snapshot().journal[cursor];
    record('arrange','runtime','event.admit',{event_id:event.id,runs:run_ids.length});
    if(operation==='runtime.crash-recovery')return recovery(ctx,dir,store,context,run_ids[0]);
    assert.equal(operation,'runtime.competing-workers');
    competition(ctx,dir,store,context,run_ids[0]);
  }finally{
    store.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

if(import.meta.main){
  assert.equal(process.argv[2],'effect');
  const {dir,backend,context,run_id}=JSON.parse(readFileSync(0,'utf8'));
  const store=open(dir,await loadEngine(backend));
  const lease=claim(store,context,'worker-alpha',run_id);
  const {dispatch}=assertOK(store.step(context,{op:'next',...lease}));
  deliver(dir,dispatch);
  process.kill(process.pid,'SIGKILL');
}
