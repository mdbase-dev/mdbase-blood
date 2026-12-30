// These three versioned result layouts have no public encoders in the
// thin client. Use its public value, target and query codecs for members.
import {data,fail,issue,wireValue} from './values.mjs';
import {continuation,readOptions} from './read.mjs';

export function digest(hash){
  if(!/^sha256:[a-f0-9]{64}$/.test(hash))fail('internal','invalid_digest');
  return Uint8Array.from(hash.slice(7).match(/../g),s=>parseInt(s,16));
}
function requireV1(m){
  if(m.get(0)!==1)fail('upgrade_required','contract_records_unsupported');
}
export async function contractRecord(snap,m,write) {
  requireV1(m);
  const {sdk}=snap,{wire:w}=sdk;
  const pos=write?1:2;
  const request={op:write?'map_contract_write':'get_contract',contract:m.get(pos),version:m.get(pos+1)};
  if(m.has(pos+2))request.type=m.get(pos+2);
  if(!write||m.has(4))request.path=snap.path(w.target.dec(m.get(write?4:1)));
  if(write){
    request.fields=m.has(5)?data(sdk,w.fmMap.dec(m.get(5))):{};
    if(m.has(6))request.unset=m.get(6);
    if(m.has(7))request.promote=m.get(7);
  }
  const result=await snap.execute(request);
  const id=result.path?w.target.enc(snap.recordId(result.path)):undefined;
  const fields=x=>w.fmMap.enc(wireValue(sdk,x));
  const contract=digest(result.contract_digest),impl=digest(result.implementation_digest);
  if(!write)return new Map([[0,1],[1,id],[2,result.path],[3,digest(result.revision)],[4,result.type],
    [5,fields(result.fields)],[6,contract],[7,impl]]);
  const base=result.base.map(({key,observed})=>w.baseField.enc({key,observed:wireValue(sdk,observed)}));
  const plan=new Map([[0,1],[1,result.type],[2,fields(result.patch)],[3,result.unset],
    [4,base],[5,contract],[6,impl]]);
  if(id){plan.set(7,id);plan.set(8,result.path);plan.set(9,digest(result.revision));}
  return plan;
}

export async function contractQuery(snap,m,session_timezone) {
  requireV1(m);
  const {sdk}=snap,{wire:w}=sdk;
  const contract=m.get(1),version=m.get(2),limit=m.get(3);
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)fail('invalid_request','invalid_page');
  const request={limit};
  if(m.has(5))request.where=m.get(5);
  if(m.has(6))request.order_by=data(sdk,m.get(6));
  const tag=sdk.revisionOf(JSON.stringify([contract,version,request.where,request.order_by,snap.version]));
  const query=readOptions({...request,cursor:m.get(4)},tag);
  const out=await snap.read('query_contract',{contract,version,query,session_timezone});
  const page={complete:true,asOf:snap.version,records:out.records.map(row=>snap.record(row)),
    hasMore:out.meta.has_more,totalCount:out.meta.total_count,diagnostics:out.diagnostics.map(issue)};
  if(out.meta.next_cursor)page.cursor=continuation(out.meta.next_cursor,tag);
  const projections=out.records.map(row=>new Map([
    [0,w.target.enc(snap.recordId(row.path))],
    [1,row.implementations.map(p=>new Map([
      [0,p.typeName],[1,w.fmMap.enc(wireValue(sdk,p.fields))],[2,p.issues.map(d=>w.issue.enc(issue(d)))]
    ]))],
  ]));
  return new Map([[0,1],[1,w.queryResult.enc(page)],[2,projections],[3,digest(out.digest)]]);
}
