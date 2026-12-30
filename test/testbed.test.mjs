import {test} from 'node:test';
import assert from 'node:assert/strict';
import {review,completed} from '../examples/fieldwork.mjs';
import {adapter} from '../scripts/testbed.mjs';

async function run(backend,id,parameters,fixtures={}) {
  const response=await adapter(backend,{kind:'mdbase.testbed.run',protocol_version:'0.1',fixtures,
    scenario:{id,operation:id,parameters,get expect(){throw Error('Read an expected answer');}}});
  assert.equal(response.scenario_id,id);
  assert.deepEqual(response.entries.map(x=>x.sequence),response.entries.map((_,i)=>i+1));
  return response.entries;
}
for(const backend of ['native','wasm']){
  test(backend+' testbed measures changed parameters and never inspects expectations',async()=>{
    const {scenarios}=await adapter(backend);
    assert.equal(new Set(scenarios).size,16);
    const artifact=structuredClone(completed);
    artifact.id='orders.paid';
    artifact.data_schema.value={type:'object',required:['record_id','revision'],
      properties:{record_id:{type:'string'},revision:{type:'integer'}}};
    const consumers=['sam','alex','dev'];
    const rows=await run(backend,'interop.event-multicast',{event_id:'another-event',consumers},
      {'contract.record-changed':{value:artifact}});
    assert.equal(rows[0].facts.contract,artifact.id);
    assert.equal(rows.at(-2).facts.event_id,'another-event');
    assert.equal(rows.at(-1).facts.deliveries,3);
    assert.deepEqual(rows.at(-1).facts.consumers,consumers);
    const altered=structuredClone(review);
    altered.id='orders.approve';
    altered.input_schema.value={type:'object',required:['record_id','label']};
    altered.output_schema.value={type:'object',required:['record_id','applied']};
    const action=await run(backend,'interop.action-single-provider',{request_id:'request-42',provider:'cooperative'},
      {'contract.record-annotate':{value:altered}});
    assert.equal(action[0].facts.contract,altered.id);
    assert.equal(action.at(-1).facts.provider,'cooperative');
    assert.equal(action.at(-1).facts.request_id,'request-42');
    altered.output_schema.value.required=['missing'];
    await assert.rejects(run(backend,'interop.action-single-provider',{request_id:'request-42',provider:'cooperative'},
      {'contract.record-annotate':{value:altered}}),/failed/);
  });
  test(backend+' testbed uses no fixtures or oracle for application-owned workflows',async()=>{
    const entries=await run(backend,'runtime.application-execution',{});
    assert.equal(entries.at(-2).facts.authorization_checked,true);
    assert.deepEqual(entries.at(-1).facts,{status:'succeeded',exact_bindings:true});
  });
}
