// Compare whole declarations, events, dispatches and responses with the
// pinned JS reference, using identical clocks, principals and ID streams.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {nativeEngine,wasmEngine} from 'mdbase-blood/node';
import {createInteropProfile} from 'mdbase-blood/interop';
import {completed,review} from '../examples/fieldwork.mjs';

const base=process.argv.includes('--dev')?'dev':'mdbase';
const path=execFileSync('scripts/spec-source',{encoding:'utf8'}).trim()+'/packages/interop';
const reference=await import('../'+path+'/dist/index.js');
const engines={
  native:nativeEngine('build/'+base),
  wasm:await wasmEngine(readFileSync('build/'+base+'.wasm')),
};
const canonical=x=>JSON.stringify(x,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const digest=x=>createHash('sha256').update(canonical(x)).digest('hex');
const schema=value=>({dialect:'json-schema-2020-12',value});
const binding=schema({type:'object',required:['tenant'],properties:{tenant:{const:'A'}}});
const payload={task:'maps.md',title:'Check maps'};
const stamp='2026-10-10T10:10:10.000Z';
const trace=async api=>{
  const out=[];
  const ids=[];
  const hooks=[];
  const authorize=[];
  const observations=[];
  const connect=application=>bridge.connect({application,implementation:application+'.local',instance_id:'region:0/test',version:'3.1.5'});
  const bridge=new api.InMemoryInteropBridge({idFactory:p=>{ids.push(p);return p+'-'+ids.length;},
    now:()=>new Date(stamp),authorize:r=>{authorize.push(r);return r.provider?.application!=='blocked'||r.operation==='register_action_provider';},
    authorizationContext:()=> 'urn:grant:events:1',onInvocation:inv=>hooks.push(inv)});
  const source=connect('fieldwork'),caller=connect('workflow'),first=connect('review'),second=connect('index'),blocked=connect('blocked');
  const event1={...completed,source_schema:binding,'x-workflow':{name:'Title'}};
  const event2={...event1,version:'2.0.0'};
  const eventInput={id:event1.id,version:'^1.0.0'};
  const channel=await caller.subscribeEvents({contract:eventInput},e=>observations.push(e));
  const events=await source.registerEventSource({declaration_id:'survey.events',contracts:[
    {contract:event1,requirement:eventInput,binding:{tenant:'A'},ordering:['subject']},
    {contract:event2,binding:{tenant:'A'}},
  ]});
  out.push(events.declaration);
  const event={contract:{id:event1.id,version:event1.version},subject:'urn:record:maps',correlation_id:'work1',
    causation_id:'move1',data:{...payload,revision:'1'},extensions:{district:'Φ',public:false}};
  const posted=await source.publishEvent(event);
  out.push(posted,await source.publishEvent({...event,id:posted.event.id}));
  out.push(await source.publishEvent({...event,contract:{...event.contract,version:event2.version}}));
  await channel.dispose();
  out.push(await source.publishEvent(event));
  const action={...review,provider_schema:binding,error_schema:schema({required:['reason']})};
  const newer={...action,version:'1.3.0'};
  const key={id:action.id,version:'^1.0.0'};
  const handler=(contract,tag)=>({contract,handler_id:'handler.'+tag,binding:{tenant:'A'},requirement:key,
    idempotency:{mode:'request',retention_seconds:30},max_concurrency:2,cancellation:'cooperative',
    handler:async (item,{invocation})=>{
      observations.push({item,invocation});
      if(item.title==='rejected')throw new api.ActionHandlerError('rejected',
        {code:'request_rejected',message:'Already reviewed',details:{reason:tag},retryable:false});
      return {path:tag+'.md',revision:'2'};
    }});
  const reg=await first.registerActionProvider({declaration_id:'review',handlers:[handler(action,'first'),handler(newer,'newer')]});
  out.push(reg.declaration);
  const also=await blocked.registerActionProvider({declaration_id:'review',handlers:[handler(newer,'blocked')]});
  out.push(also.declaration);
  const call={contract:key,input:payload,idempotency_key:'work-1',correlation_id:'flow',causation_id:'abc',
    deadline:'2026-10-10T10:12:30.000Z',subject:'urn:review:maps'};
  const ok=await caller.invokeAction(call);
  out.push(ok,await caller.invokeAction({...call,request_id:ok.request_id}));
  out.push(await caller.invokeAction({...call,input:{...payload,title:'rejected'}}));
  const more=await second.registerActionProvider({declaration_id:'index',handlers:[handler(newer,'second')]});
  out.push(more.declaration);
  async function fail(fn) {
    try {await fn();throw new Error('Expected a rejection');}
    catch(e){if(!e.code)throw e;out.push(e.code);}
  }
  await fail(()=>caller.invokeAction(call));
  out.push(await caller.invokeAction({...call,requested_provider:{application:'index'}}));
  await fail(()=>caller.invokeAction({...call,contract:{...key,version:'^3.0.0'}}));
  await fail(()=>caller.invokeAction({...call,requested_provider:{application:'missing'}}));
  await fail(()=>caller.invokeAction({...call,contract:{id:'missing.act',version:'1.2.3'}}));
  out.push(bridge.describe());
  await more.dispose();
  await first.dispose();
  await fail(()=>caller.invokeAction(call));
  await blocked.dispose();
  await fail(()=>caller.invokeAction(call));
  await source.dispose();
  out.push(bridge.describe());
  await bridge.dispose();
  return {out,hooks,observations,ids,authorize};
};
async function references(api) {
  const results=[];
  for(const artifact of [completed,review,{kind:'mdbase.contract',contract_type:'record',id:'field.note',
      version:'2.3.4',record_schema:schema({type:'object'})}]){
    const key=artifact.contract_type==='event'?'data_schema':artifact.contract_type==='action'?'input_schema':'record_schema';
    for(const version of ['0.1.0','1.0.0-rc.10','1.2.3+experiment.5','1.0.0-alpha+1']){
      for(const value of [0.00001,0.1,123.125,1e-7,12,999999999999999]){
        const extra={properties:{'🎒':{minimum:value},'\uE000':{type:'string'},'Ω':{default:'first\n"Quoted"'}}};
        const input={...artifact,version,[key]:schema(extra),'x-title':'excluded',description:'ignored'};
        results.push(await api.exactContractReference(input));
      }
    }
  }
  return results;
}
const expected=await trace(reference);
const refs=await references(reference);
for(const [name,engine] of Object.entries(engines)){
  const api=createInteropProfile(engine);
  const actual=await trace(api);
  for(const key in expected)assert.deepEqual(actual[key],expected[key],name+' '+key);
  console.log(name,'trace',Object.values(actual).reduce((sum,x)=>sum+x.length,0),'entries',digest(actual));
  const hashes=await references(api);
  for(const [i,item] of refs.entries())assert.deepEqual(hashes[i],item,name+' contract #'+i);
  console.log(name,'contract references',refs.length,digest(hashes));
}
