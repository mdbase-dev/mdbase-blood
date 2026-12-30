#!/usr/bin/env node
// mdbase-testbed protocol 0.1. The official runner owns schema validation
// and comparison. The adapter receives only operation inputs below.
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {Collection} from 'mdbase-blood';
import {runtime} from './testbed-runtime.mjs';
import {actions,events} from './testbed-interop.mjs';
import {loadEngine} from 'mdbase-blood/node';

const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)));
const protocol_version='0.1';

const handlers={
  'core.shared-contract-consumers':contracts,
  'core.shared-type-contracts':contracts,
  'interop.action-ambiguous':actions,
  'interop.action-explicit-provider':actions,
  'interop.action-single-provider':actions,
  'interop.application-event-multicast':events,
  'interop.application-provider-lifecycle':actions,
  'interop.authority-boundary':actions,
  'interop.contract-digest-drift':events,
  'interop.event-multicast':events,
  'interop.invalid-payload':events,
  'interop.provider-disappearance':actions,
  'interop.request-replay':actions,
  'runtime.application-execution':runtime,
  'runtime.competing-workers':runtime,
  'runtime.crash-recovery':runtime,
};
const roles=['contract_store','record_consumer','event_source','event_consumer','action_caller','action_provider','bridge','runtime','runtime_store'];
const profiles=['data_contracts','event_action_interop/0.1','runtime/0.2'];

function document(value){return '---\n'+JSON.stringify(value)+'\n---\n';}

function contracts({engine,operation,parameters,fixtures,record}) {
  const many=operation==='contract.multiple-views';
  const files=Object.create(null);
  const contracts=new Map();
  const path='Note.md';
  for(const {kind,value} of Object.values(fixtures)){
    switch(kind){
      case 'contract':
        files['_contracts/'+value.id+'.md']=document(value);
        contracts.set(value.id,value);
        break;
      case 'type': files['_types/'+value.name+'.md']=document(value);break;
      case 'record': files[path]=document(value);break;
      default: throw Error('Unexpected contract fixture');
    }
  }
  const loaded=new Collection(engine,files).execute({op:'catalog'});
  const refs=Array.from(contracts.keys()).map(id=>loaded.contracts.find(row=>row.id===id));
  const aliases=refs.map(ref=>loaded.implementations.find(m=>m.contract===ref.id&&m.version===ref.version));
  assert.ok(loaded.valid&&refs.every(Boolean)&&aliases.every(Boolean));
  const keys=refs.map(row=>row.id);
  record('arrange','contract-store','contract.load',many?{contracts:keys}:{contract:keys[0],version:refs[0].version});
  const implementations=aliases.map(row=>row.contract);
  assert.ok(aliases.every(row=>row.type===loaded.types[0]));
  record('arrange','contract-store','type.load',{type:loaded.types[0],implements:many?implementations:implementations[0]});
  const seen=parameters.consumers.map((actor,i)=>{
    const {id,version,digest}=refs[many?i:0];
    const data=new Collection(engine,files).getContract(path,{contract:id,version});
    assert.equal(data.contract_digest,digest);
    assert.equal(data.implementation_digest,aliases[many?i:0].digest);
    // The testbed compares the selected required fields. The summary
    // interface also exposes an optional category in the full projection.
    const fields=contracts.get(id).record_schema.value.required;
    const view=Object.fromEntries(fields.map(k=>[k,data.fields[k]]));
    record('act',actor,'contract-view.read',{contract:id,view});
    return {...data,view};
  });
  const [a,b]=seen;
  record('observe','testbed','contract-view.compare',many?
    {same_record:a.path===b.path&&a.revision===b.revision,views_are_distinct:!same(a.view,b.view)}:
    {consumers:seen.length,same_contract:a.contract_digest===b.contract_digest,same_view:same(a.view,b.view)});
}

export async function adapter(backend,request) {
  assert.ok(['native','wasm'].includes(backend));
  const implementation={id:'mdbase-blood.'+backend,name:'mdbase-blood',version,language:'Blood',target:backend};
  if(!request)return {kind:'mdbase.testbed.adapter',protocol_version,implementation,profiles,roles,scenarios:Object.keys(handlers)};
  assert.equal(request.kind,'mdbase.testbed.run');
  assert.equal(request.protocol_version,protocol_version);
  const {id,operation,parameters}=request.scenario;
  if(!Object.hasOwn(handlers,id))throw Error('Unsupported scenario '+id);
  const entries=[];
  function record(phase,actor,op,facts,outcome='succeeded'){
    entries.push({sequence:entries.length+1,phase,actor,operation:op,outcome,facts});
  }
  const engine=await loadEngine(backend);
  await handlers[id]({backend,engine,operation,parameters,fixtures:request.fixtures,record});
  return {kind:'mdbase.testbed.transcript',protocol_version,scenario_id:id,implementation,entries};
}

if(import.meta.main){
  const [backend,command]=process.argv.slice(2);
  if(!['run','describe'].includes(command))throw Error('Expected native|wasm describe|run');
  const request=command==='run'?JSON.parse(readFileSync(0,'utf8')):undefined;
  console.log(JSON.stringify(await adapter(backend,request)));
}
