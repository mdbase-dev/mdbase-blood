// Completing a survey task creates a typed review task pointing back to it.
// All edits happen in an isolated in-memory copy of the example files.
import {readFileSync} from 'node:fs';
import {Collection,loadEngine} from 'mdbase-blood/node';
import {InteropBridge} from 'mdbase-blood/interop';

const schema=(...required)=>({dialect:'json-schema-2020-12',value:{
  type:'object',required,additionalProperties:false,
  properties:Object.fromEntries(required.map(key=>[key,{type:'string',minLength:1}]))
}});
export const completed={
  kind:'mdbase.contract',version:'1.0.0',contract_type:'event',id:'survey.task.completed',
  data_schema:schema('task','title','revision'),
};
export const review={
  kind:'mdbase.contract',version:'1.0.0',contract_type:'action',id:'survey.review.create',
  input_schema:schema('task','title'),output_schema:schema('path','revision'),
  behavior:{idempotency:'required',cancellation:'cooperative'},
};
export const workflow={
  type:'runtime_workflow',id:'survey.followup',name:'Review completed survey work',version:'1.0.0',enabled:true,
  triggers:[{id:'completed',event:{id:completed.id,version:'^1.0.0'}}],
  steps:[{id:'review',action:{id:review.id,version:'^1.0.0'},requires:{capabilities:['record.write']},
    input:{task:{$expr:'event.data.task'},title:{$expr:'event.data.title'}}}],
};
export const policy={type:'runtime_policy',id:'survey.local',version:'1.0.0',enabled:true,
  executors:{default:'survey.runtime'},grants:[{capability:'record.write',mode:'allow'}]};

export function fieldwork(engine) {
  const task='Tasks/Print maps.md';
  const text=path=>readFileSync(new URL('tasks/'+path,import.meta.url),'utf8');
  const db=new Collection(engine,{'_types/task.md':text('_types/task.md'),[task]:text(task)});
  const describe=()=>{
    const {frontmatter:{title,status},revision}=db.read(task);
    if(status!=='done')throw Error('Task is still open');
    return {task,title,revision};
  };
  const complete=()=>{
    db.update(task,{status:'done'});
    return describe();
  };
  const followup=({task:source,title})=>{
    const expected=describe();
    if(source!==expected.task||title!==expected.title)throw Error('Task changed');
    const path=source.replace('Tasks/','Tasks/Review ');
    const target=source.slice(0,-3);
    const name='Review '+title;
    const body='Check the result of [['+target+']].\n';
    if(!Object.hasOwn(db.snapshot(),path))db.create(path,{type:'task',title:name,status:'open'},body);
    const note=db.read(path);
    if(note.frontmatter.title!==name||note.body!==body)throw Error('Unexpected review note');
    return {path,revision:note.revision};
  };
  return {db,complete,followup};
}

export function identity(application) {
  return {application,implementation:application+'.local',version:'1.0.0'};
}
export async function run(engine) {
  const {db,complete,followup}=fieldwork(engine);
  const bridge=new InteropBridge(engine,{scope:'survey'});
  const source=bridge.connect('tasks',{identity:identity('tasks'),
    allow:{register_contract:[completed.id],register_source:[completed.id],publish:[completed.id]}});
  const provider=bridge.connect('reviewer',{identity:identity('reviewer'),
    allow:{register_contract:[review.id],register_provider:[review.id]}});
  const runner=bridge.connect('coordinator',{identity:identity('coordinator'),
    allow:{subscribe:[completed.id],invoke:[review.id]}});
  const feed=source.source(completed,{source:'urn:survey:tasks'});
  const action=provider.provide(review,followup,{idempotency:'request'});
  const receipts=[];
  runner.subscribe(feed.contract,async event=>{
    const {task,title}=event.data;
    const outcome=await runner.invoke(action.contract,{task,title},
      {request_id:event.id,idempotency_key:event.id,causation_id:event.id});
    receipts.push(outcome);
  });
  const data=complete();
  const result=await source.publish(feed.id,data,{id:data.revision});
  const replay=await source.publish(feed.id,data,{id:data.revision});
  if(result.deliveries[0]?.status!=='delivered'||!replay.duplicate||receipts.length!==1||
     receipts[0].status!=='succeeded')throw Error('Follow-up failed');
  return {completed:data.task,created:receipts[0].output.path,duplicate:replay.duplicate,
    open:db.query({where:'status == "open"'}).paths};
}
if(import.meta.main)console.log(await run(await loadEngine(process.argv[2])));
