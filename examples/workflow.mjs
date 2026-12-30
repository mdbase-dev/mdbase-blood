// Complete a real task, publish its revision and let a runtime workflow
// create a linked review task. This uses only a fresh disposable folder.
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Collection} from 'mdbase-blood/local';
import {loadEngine} from 'mdbase-blood/node';
import {createInteropProfile} from 'mdbase-blood/interop';
import {createWorkflowRuntime} from 'mdbase-blood/workflow';
import {completed,review,workflow,policy,identity} from './fieldwork.mjs';

export async function run(backend='wasm'){
  const engine=await loadEngine(backend);
  const runtime=createWorkflowRuntime(engine);
  const {InMemoryInteropBridge}=createInteropProfile(engine);
  const roles={source:['register_event_source','publish_event'],provider:['register_action_provider'],
    runner:['subscribe_event','invoke_action']};
  const hub=new InMemoryInteropBridge({
    authorize:({principal,operation})=>roles[principal.application]?.includes(operation)===true
  });
  const source=hub.connect(identity('source')),provider=hub.connect(identity('provider'));
  const client=hub.connect(identity('runner'));
  const root=mkdtempSync(join(process.cwd(),'mdbase-workflow-'));
  const path='Tasks/Print maps.md',target='Tasks/Review Print maps.md';
  let db;
  try{
    db=await Collection.init(root,{name:'Fieldwork',timezone:'UTC'},{backend});
    mkdirSync(join(root,'_mdbase/types'),{recursive:true});
    copyFileSync(new URL('./tasks/_types/task.md',import.meta.url),join(root,'_mdbase/types/task.md'));
    await db.rescan();
    const draft=await db.create({path,frontmatter:{type:'task',title:'Print maps',status:'open'}});
    const contract={id:completed.id,version:completed.version};
    await source.registerEventSource({declaration_id:'tasks',contracts:[{contract:completed}]});
    let calls=0;
    await provider.registerActionProvider({declaration_id:'reviews',handlers:[{
      contract:review,handler_id:'create',idempotency:{mode:'request'},
      handler:async({task,title},{invocation})=>{
        calls++;
        assert.equal(task,path);
        const record=await db.get(task);
        assert.equal(record.id,invocation.subject);
        assert.equal(record.revision,invocation.causation_id);
        assert.equal(record.frontmatter.status,'done');
        assert.equal(title,record.frontmatter.title);
        const note=await db.create({path:target,frontmatter:{type:'task',title:'Review '+title,status:'open'},
          body:'Check the result of [[Tasks/Print maps]].\n'});
        return {path:note.path,revision:note.revision};
      },
    }]});
    const bridge=hub.describe();
    const plan=await runtime.preflightWorkflow(workflow,bridge,policy);
    assert.equal(plan.valid,true,JSON.stringify(plan.diagnostics));
    const execute=event=>runtime.executeRuntimeEvent({
      client,bridge,workflow,policy,event,trigger_id:'completed'
    });
    const executions=[];
    await client.subscribeEvents({contract},async event=>{executions.push(await execute(event));});
    const done=await db.update(draft,{set:{status:'done'},ifRevision:draft.revision});
    // A redelivery must carry the original timestamp as well as the same ID.
    const publication={contract,id:done.revision,subject:done.id,time:new Date().toISOString(),
      data:{task:path,title:done.frontmatter.title,revision:done.revision}};
    const {event,deliveries}=await source.publishEvent(publication);
    assert.equal(deliveries,1);
    assert.equal(executions[0]?.status,'succeeded',JSON.stringify(executions[0]?.diagnostics));
    const [step]=executions[0].steps;
    assert.equal(step.outcome.provider_declaration_digest,plan.plan.steps[0].provider_declaration_digest);
    assert.equal((await source.publishEvent(publication)).duplicate,true);
    assert.equal(executions.length,1);
    assert.deepEqual(await execute(event),executions[0]);
    assert.equal(calls,1);
    await db.close();
    db=await Collection.open(root,{backend:backend==='native'?'wasm':'native'});
    const notes=await db.query({types:['task'],where:'status == "open"',include_body:true});
    assert.deepEqual(notes.records.map(x=>x.path),[target]);
    assert.equal(notes.records[0].revision,step.output.revision);
    assert.match(readFileSync(join(root,target),'utf8'),/\[\[Tasks\/Print maps\]\]/);
    return {completed:path,workflow:executions[0].workflow,created:step.output.path,
      status:executions[0].status,duplicate:true,providerCalls:calls};
  } finally {
    try{await hub.dispose();await db?.close();}
    finally{rmSync(root,{recursive:true,force:true});}
  }
}
if(import.meta.main)console.log(await run(process.argv[2]));
