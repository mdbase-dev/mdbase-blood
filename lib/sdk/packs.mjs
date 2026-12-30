// Wire the public SDK's plan_type_pack_v1 request to the read-only
// Blood planner. Writing remains the SDK's ordinary submit/receipt path.
import {data,fail,wireValue} from './values.mjs';
import {digest} from './contracts.mjs';

export async function planTypePack(snap,m){
  if(m.get(0)!==1||!(m.get(1) instanceof Map)||typeof m.get(2)!=='string')
    fail('invalid_request','invalid_type_pack_request');
  const args={provision:data(snap.sdk,m.get(1)),installed_by:m.get(2)};
  for(const [i,name] of [[3,'adopt'],[4,'preserve_seed_targets'],[5,'target_overrides'],[6,'allow_downgrade']]){
    if(m.has(i))args[name]=data(snap.sdk,m.get(i));
  }
  if(m.has(7)){
    const raw=m.get(7);
    if(!(raw instanceof Uint8Array)||raw.length!==32)fail('invalid_request','invalid_type_pack_request');
    args.expected_digest='sha256:'+Array.from(raw,b=>b.toString(16).padStart(2,'0')).join('');
  }
  const {assessment,writes}=await snap.read('plan_type_pack',args);
  const out=new Map([[0,1],[1,wireValue(snap.sdk,assessment)]]);
  if(m.has(7)){
    if(!Array.isArray(writes))fail('internal','missing_guarded_writes');
    out.set(2,writes.map(change=>{
      const {path,doc,baseRevision,mustNotExist}=change;
      const write=new Map([[0,path],[3,mustNotExist===true]]);
      if(doc!==undefined)write.set(1,doc);
      if(baseRevision!==undefined)write.set(2,digest(baseRevision));
      if(!baseRevision&&!mustNotExist)fail('internal','unguarded_resource_write');
      return write;
    }));
  }
  return out;
}
