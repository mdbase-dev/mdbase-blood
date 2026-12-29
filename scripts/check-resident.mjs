// Also compare the resident sessions against the one-shot planner which
// runs against the pinned Rust reference in the parent test. Reuse each
// process or WASM instance across histories to catch leaked state.
import {openNativeSession,openWasmSession} from '../lib/node.mjs';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

export function residentChecks(){
  const runs=[];
  const enabled=process.argv.includes('--resident');
  function add(requests,replies){
    if(enabled) requests.forEach((request,i)=>runs.push([request,replies[i]]));
  }
  async function finish(){
    if(!enabled)return;
    const dev=process.argv.includes('--dev');
    const service=await openNativeSession({},dev?{executable:'build/dev'}:{});
    const memory=await openWasmSession(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'),{});
    let rejected=0,late=0;
    try{
      for(const [i,[{state,mutations},expected]] of runs.entries()){
        const lateFailure=expected.valid && i%4===1;
        const commands=[
          {action:'history_open',state,policy:'synced'},
          {action:'history_checkpoint'},
          {action:'history_plan',mutations,if_version:0},
          {action:'history_checkpoint',if_version:0},
          ...(lateFailure?[{action:'history_append',mutations:[...mutations,{ops:[]}],if_version:0},
            {action:'history_checkpoint',if_version:0}]:[]),
          {action:'history_append',mutations,if_version:0},
          {action:'history_checkpoint'}
        ];
        const perform=engine=>Promise.all(commands.map(command=>engine.send(command)));
        const transport=perform(service);
        const replies=await perform(memory);
        assert.deepEqual(replies,await transport,'target disagreement at history '+i);
        const [opened,before,preview,after]=replies;
        const applied=replies.at(-2);
        const last=replies.at(-1);
        assert.deepEqual(opened,{valid:true,version:0});
        assert.equal(before.valid,true);
        assert.deepEqual(after,before,'preview leaked a change at '+i);
        if(lateFailure){
          assert.equal(replies[4].valid,false);
          assert.equal(replies[4].index,mutations.length);
          assert.deepEqual(replies[5],before,'rollback skew at '+i);
          late++;
        }
        if(expected.valid){
          const out={valid:true,entries:expected.entries};
          assert.deepEqual(preview,{...out,version:0});
          assert.deepEqual(applied,{...out,version:mutations.length});
          assert.deepEqual(last,{valid:true,state:expected.state,version:mutations.length});
        }else{
          assert.deepEqual(preview,{...expected,version:0});
          assert.deepEqual(applied,preview);
          assert.deepEqual(last,before,'rejected history leaked a change at '+i);
          rejected++;
        }
      }
    }finally{
      await service.close();
      await memory.close();
    }
    console.log('Resident history planner (native + WASM)',{previews:runs.length,rejected,late});
  }
  return {add,finish};
}
