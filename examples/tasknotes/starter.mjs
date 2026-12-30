// Staged alongside the app. Install the declaration's own provisions with
// normal public plan/apply calls. No synthetic types or application catalog.
import {Replica} from './lib/replica.mjs';
import {openSdkHost} from './lib/sdk.mjs';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import manifest from './src/generated/mdbase-app.json';

export const required=manifest.provisions.type_packs;
export const empty={'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, base]\n'};
// Every pack has its own digest over the shared mdbase.lock.yaml as well as
// its resources. Review the second pack against the output of the first.
// Keep the exact plans from the preview, including their digest, for apply.
export async function plans({engine,peer,client}){
  const plan=(owner,pack)=>owner.typePacks.plan(pack,{installedBy:manifest.id});
  const list=[];
  let preview,shadow;
  try{
    for(const pack of required){
      const row=await plan(shadow??client,pack);
      list.push(row);
      if(row.status==='current'||!row.canApply)continue;
      if(!shadow){
        const clone=Replica.restore(engine,await peer.serialize());
        preview=await openSdkHost(sdk,engine,clone);
        shadow=await preview.client();
      }
      const result=await shadow.typePacks.apply(row);
      if(result.outcome!=='pending')throw Error('Cannot stage the next type pack.');
    }
    return list;
  }finally{
    await shadow?.close();
    await preview?.close();
  }
}

export async function install(client,reviewed){
  const outcomes=[];
  for(const [i,provision] of required.entries()){
    const plan=reviewed?.[i]??await client.typePacks.plan(provision,{installedBy:manifest.id});
    if(!plan.canApply&&plan.status!=='current'){
      throw Error('Cannot install '+provision.manifest.id+' ('+plan.status+')');
    }
    const result=await client.typePacks.apply(plan,{wait:'confirmed'});
    outcomes.push(result.outcome);
  }
  return outcomes;
}

export const board='Views/Fieldwork.base';
export const source='filters:\n  and:\n    - file.hasTag("task")\nviews:\n  - type: tasknotesTaskList\n    name: Fieldwork\n    order: [title, status, priority, due]\n    sort:\n      - property: due\n        direction: ASC\n';
