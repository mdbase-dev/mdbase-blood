import {checkResult,fail,issue,only,wireValue} from './values.mjs';

const MAX_RESOURCE=1<<20,MAX_PAGE=2<<20;
const inclusion=['image','audio','video','pdf','other'];
export function describe(snapshot,definitions){
  const info=snapshot.read('describe',{definitions});
  const value=x=>wireValue(snapshot.sdk,x);
  const types=info.types.map(t=>({
    ...only(t,['name','version','revision','path']),
    implements:t.implements.map(i=>({
      ...only(i,['contract','version','digest']),fields:value(i.fields),
      ...(i.binding?{binding:value(i.binding)}:{})
    })),
    ...(definitions?{definition:value(t.definition),schema:value(t.schema)}:{})
  }));
  const contracts=info.contracts.map(c=>({
    ...only(c,['id','version','path','digest','contractType','implementedBy']),
    ...(definitions?{schemas:value(c.schemas)}:{})
  }));
  const result=snapshot.sdk.wire.describeResult.enc({types,contracts,settings:value(info.settings),
    specVersion:info.specVersion,inclusion:{include:inclusion},issues:info.issues.map(issue)});
  if(definitions&&snapshot.sdk.encode(result).length>8<<20)fail('too_large','definitions_budget_exceeded');
  return result;
}
export function describeTyping(snapshot,types,paths){
  const {fields}=snapshot.read('describe_typing',{types,paths});
  return snapshot.sdk.wire.describeTypingResult.enc({catalogGeneration:snapshot.version,fields});
}

function execute(snap,input){
  return checkResult(snap.db.plan(input).results[0]);
}
export function newType(snap,doc){
  return snap.sdk.wire.newTypeFile.enc(only(execute(snap,{op:'new_type_file',doc}),['name','path']));
}
function resource(snap,{path,revision,bytes:size},include){
  const {confirmed,visible}=snap.view;
  if(size>MAX_RESOURCE)fail('too_large','resource_budget_exceeded');
  const state=visible.files[path]===confirmed.files[path]?'confirmed':'pending';
  return {path,revision,size,state,...(include?{text:visible.files[path]}:{})};
}
export function getResource(snap,path) {
  const row=execute(snap,{op:'read_resource',path});
  return snap.sdk.wire.resourceView.enc(resource(snap,row,true));
}
export function listResources(snap,params) {
  const folder=params.get(0)??'',text=params.get(1)??false,cursor=params.get(2),limit=params.get(3)??128;
  if(typeof folder!=='string'||typeof text!=='boolean'||!Number.isSafeInteger(limit)||limit<1)
    fail('invalid_request','resource_list');
  if(limit>128)fail('too_large','resource_budget_exceeded');
  const rows=execute(snap,{op:'list_resources'}).resources.filter(r=>!folder||r.path.startsWith(folder+'/'));
  const token=pos=>snap.sdk.revisionOf(JSON.stringify(['r1',folder,text,snap.version,pos]));
  let start=0;
  if(cursor!==undefined){
    const [,pos,hash]=/^r1[.]([0-9]+)[.](sha256:[0-9a-f]{64})$/.exec(cursor)??[];
    if(!pos||!Number.isSafeInteger(+pos))fail('invalid_request','cursor_invalid');
    start=Number(pos);
    if(start>=rows.length||token(start)!==hash)fail('invalid_request','cursor_stale');
  }
  let budget=MAX_PAGE-128;
  const resources=[];
  for(let i=start;i<rows.length&&resources.length<limit;i++){
    const row=rows[i];
    budget-=128+new TextEncoder().encode(row.path).length+(text?row.bytes:0);
    if(budget<0)break;
    resources.push(resource(snap,row,text));
  }
  const position=start+resources.length,complete=position===rows.length;
  const out={resources,complete};
  if(!complete){
    if(!resources.length)fail('too_large','resource_budget_exceeded');
    out.cursor='r1.'+position+'.'+token(position);
  }
  return snap.sdk.wire.listResourcesResult.enc(out);
}
