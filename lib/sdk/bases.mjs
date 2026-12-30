// Local adapter for the public SDK's separate Bases port. Blood owns the
// capture clock, discovery, selection, collation and typed cell values. This
// file only translates their wire formats and tracks each session's cursor.
import {ClientFailure,fail,problem,wireValue} from './values.mjs';
import {digest} from './contracts.mjs';

const profile='whole-view-synthetic-policy-reference-v1';
const expr=new TextEncoder();
const length=value=>expr.encode(value).length;
const struct=(...fields)=>new Map(fields.map((v,k)=>[k,v]));
const bytes=(sdk,id)=>sdk.fromHex(id.replaceAll('-',''));
const fences=new WeakMap();
// A snapshot is immutable. These tables never hold past generations alive
// when a client abandons its cursor or the host admits another write.
const inventories=new WeakMap();
const listings=new WeakMap();
function fence(snap){
  if(!fences.has(snap))fences.set(snap,snap.sdk.revisionOf('mdbase-blood/bases/1/'+snap.version+'/'+snap.sdk.uuidv7()));
  return digest(fences.get(snap));
}
function refuse(code,reason,message=reason){
  throw new ClientFailure(code,reason,message);
}
function invalid(){refuse('invalid_request','invalid_bases_request');}
function stale(){refuse('conflict','view_discovery_stale');}
function tooLarge(){refuse('invalid_request','query_budget_exceeded','bases_output');}
function uint(n,max=0xffffffff){if(!Number.isInteger(n)||n<0||n>max)invalid();return n;}
function text(s,max=4096){if(typeof s!=='string'||length(s)>max)invalid();return s;}
function blob(value,n){if(!(value instanceof Uint8Array)||value.length!==n)invalid();return value;}
function record(sdk,value){
  const h=sdk.toHex(blob(value,16));
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
function layout(m,count){
  if(!(m instanceof Map)||m.size!==count)invalid();
  for(let i=0;i<count;i++)if(!m.has(i))invalid();
}
function order(a,b){return a<b?-1:a>b?1:0;}
function compare(a,b){
  const x=expr.encode(a),y=expr.encode(b);
  for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];
  return x.length-y.length;
}
function field({namespace,key}){return namespace+'["'+key.replace(/["\\]/g,'\\$&')+'"]';}
function f64(sdk,n){
  if(!Number.isFinite(n))tooLarge();
  return new sdk.Float64(n);
}
function cell(sdk,zone,value,depth=1){
  if(!Array.isArray(value)||depth>32)tooLarge();
  const [tag,x,y,z]=value;
  switch(tag){
    case 0:case 1:return value;
    case 2:return [2,f64(sdk,x)];
    case 3:case 8:return [tag,text(x)];
    case 4:
      if(!Number.isSafeInteger(x))tooLarge();
      return [4,x,text(y),zone,z];
    case 5:return [5,x.map(n=>f64(sdk,n)),text(y)];
    case 6:
      if(x.length>4096)tooLarge();
      return [6,x.map(v=>cell(sdk,zone,v,depth+1))];
    case 7:{
      const keys=Object.keys(x).sort(compare);
      if(keys.length>4096)tooLarge();
      return [7,new Map(keys.map(k=>[text(k),cell(sdk,zone,x[k],depth+1)]))];
    }
    default:fail('internal','unknown_bases_cell');
  }
}
function clock(sdk,row){
  return sdk.wire.opClock.enc({instant:row.now_ms,tz:row.timezone,localDate:row.local_date});
}
function descriptor(snap,base,view){
  const implementations=base.implementations.map(i=>struct(text(i.type),text(i.version),
    digest(i.contract_digest),digest(i.implementation_digest)));
  if(!implementations.length||implementations.length>16)tooLarge();
  return struct(bytes(snap.sdk,snap.recordId(base.path)),text(base.path),digest(base.revision),
    view.index,view.name===null?null:text(view.name),text(view.type),implementations);
}
function selection(snap,m,at){
  const uuid=record(snap.sdk,m.get(at));
  const path=snap.view.visible.ids[snap.ids.real(uuid)];
  if(!path||snap.recordId(path)!==uuid)refuse('conflict','concurrent_modification');
  return {path,if_revision:'sha256:'+snap.sdk.toHex(blob(m.get(at+1),32)),index:uint(m.get(at+2))};
}
function projection(m){
  const args={};
  if(m.has(6)){
    const w=m.get(6);
    layout(w,2);
    args.window={offset:uint(w.get(0)),limit:uint(w.get(1),65536)};
    if(!args.window.limit)invalid();
  }
  if(m.has(7)){
    const names=m.get(7);
    if(!Array.isArray(names)||names.length>128||names.length!==new Set(names).size)invalid();
    if(names.reduce((n,name)=>n+(text(name,256)?length(name):Infinity),0)>16384)invalid();
    args.row_properties=names;
  }
  const hints=m.get(3);
  if(!(hints instanceof Map)||hints.size>4096)invalid();
  let total=0;
  for(const [key,v] of hints)if((total+=length(text(key))+length(text(v)))>65536)invalid();
  args.property_types=Object.fromEntries(hints);
  return args;
}

async function query(snap,zone,args,now=Date.now()){
  text(zone,128);
  if(!zone||zone==='local')refuse('invalid_request','invalid_timezone');
  try{
    return await snap.execute({...args,'x-blood-app':true,now_ms:now,timezone:zone});
  }catch(e){
    if(e.detail==='view_inventory_expired'&&args['x-blood-order'])return null;
    if(e.code==='concurrent_modification')refuse('conflict','concurrent_modification');
    if(e.detail?.startsWith('timezone_'))refuse('invalid_request','invalid_timezone');
    if(e.code==='not_found')refuse('invalid_request','view_unsupported_construct','base_view_not_found');
    if(e.code?.startsWith('view_')||e.code==='query_budget_exceeded'||e.code==='query_cancelled')
      refuse('invalid_request',e.code,e.detail);
    throw e;
  }
}

async function execute(snap,m){
  if(m.get(5)!==profile||m.size!==6+Number(m.has(6))+Number(m.has(7)))invalid();
  const {sdk}=snap;
  const zone=m.get(4),now=Date.now();
  const args={op:'execute_base',...selection(snap,m,0),...projection(m)};
  let inventory=inventories.get(snap);
  if(!inventory){
    // Map imported IDs too. Equal sort keys follow the SDK's UUID order.
    const paths=Object.values(snap.view.visible.ids).map(path=>[snap.recordId(path),path])
      .sort((a,b)=>order(a[0],b[0])).map(([,path])=>path);
    inventory={paths};
    inventories.set(snap,inventory);
  }
  const key=JSON.stringify([zone,args.path,args.index,args.property_types]);
  let r;
  if(args.window&&inventory.token&&key===inventory.key){
    r=await query(snap,zone,{...args,'x-blood-order':inventory.token},now);
  }
  // A different view or clock can evict the order. Always retry at the
  // same instant with the full inventory. Never drop tie-breaking.
  if(!r){
    r=await query(snap,zone,{...args,inventory_order:inventory.paths},now);
    inventory.key=key;
    inventory.token=r['x-blood-order'];
  }
  if(r.columns.length>64||r.rows.length>65536||r.groups.length>65536)tooLarge();
  const encode=v=>cell(sdk,r.timezone,v);
  const columns=struct(r.columns.map(c=>text(field(c))),
    r.unavailable_columns.map(d=>struct(d.index,'view_metadata_unavailable',text(d.detail))));
  const rows=r.rows.map(row=>[bytes(sdk,snap.recordId(row.path)),text(row.path),digest(row.revision),
    row.cells.map(c=>c.unavailable?[9,'view_metadata_unavailable',text(c.unavailable)]:encode(c.value))]);
  const groups=r.groups.map(g=>[encode(g.key),g.rows]);
  const result=struct(1,descriptor(snap,r,r.view),columns,rows,groups,clock(sdk,r),fence(snap));
  if(r.window){
    const {request,total_rows,groups:parts}=r.window;
    if(total_rows>65536)tooLarge();
    result.set(8,struct(request.offset,request.limit,total_rows,parts.map(g=>[g.ordinal,g.total_rows,g.row_ordinals])));
  }
  const summaries=Object.entries(r.summaries);
  if(summaries.length)result.set(9,summaries.map(([name,v])=>[text(name),encode(v)]));
  if(r.row_properties)result.set(10,r.row_properties.map(row=>[row.types,sdk.wire.fmMap.enc(wireValue(sdk,row.properties))]));
  return result;
}

async function source(snap,m){
  layout(m,5);
  if(m.get(0)!==1)invalid();
  const selected=selection(snap,m,1),{path,index,if_revision}=selected;
  const source=snap.view.visible.files[path];
  if(snap.sdk.revisionOf(source)!==if_revision)stale();
  if(length(source)>512*1024)tooLarge();
  const row=await query(snap,m.get(4),{op:'list_bases',path});
  const base=row.bases.find(b=>b.path===path);
  if(!base||!base.views[index])refuse('invalid_request','view_unsupported_construct','base_view_not_found');
  return struct(1,descriptor(snap,base,base.views[index]),source,clock(snap.sdk,row),fence(snap));
}

async function list(snap,m,slot){
  layout(m,4);
  const [version,zone,limit,token]=[m.get(0),text(m.get(1),128),uint(m.get(2),128),m.get(3)];
  if(!limit||![1,2].includes(version))invalid();
  const {sdk}=snap;
  let start=0,now=Date.now(),captured;
  if(token!==null){
    const prior=slot.cursor;
    if(!prior||prior.id!==sdk.toHex(blob(token,32)))stale();
    slot.cursor=null;
    if(prior.version!==snap.version)stale();
    if(prior.zone!==zone)refuse('conflict','concurrent_modification');
    start=prior.start;
    now=prior.now;
    captured=prior.captured;
  }
  let entries=captured&&listings.get(snap);
  if(!entries){
    const row=await query(snap,zone,{op:'list_bases'},now);
    captured=clock(sdk,row);
    entries=[];
    for(const {path,revision,implementations,views} of row.bases){
      // Do not keep source projections alive between discovery pages.
      const base={path,revision,implementations};
      const id=snap.recordId(path);
      for(const view of views)entries.push({id,base,view});
    }
    for(const error of row.diagnostics)entries.push({id:snap.recordId(error.path),error});
    entries.sort((a,b)=>order(a.id,b.id)||(a.view?.index??0)-(b.view?.index??0));
    listings.set(snap,entries);
  }
  const views=[],errors=[];
  while(start<entries.length&&views.length<limit&&errors.length<32){
    const {base,view,error,id}=entries[start++];
    if(error){
      if(version!==2)refuse('invalid_request',error.code,error.detail);
      errors.push(struct(bytes(sdk,id),text(error.path),digest(sdk.revisionOf(snap.view.visible.files[error.path])),
        text(error.code,128),text(error.detail,128)));
    }else views.push(descriptor(snap,base,view));
  }
  const next=start<entries.length?digest(sdk.revisionOf(sdk.uuidv7())):null;
  const result=struct(1,views,captured,fence(snap),next);
  if(version===2)result.set(5,errors);
  slot.cursor=next?{id:sdk.toHex(next),version:snap.version,zone,start,now,captured}:null;
  return result;
}

export async function readBases(snap,slot,method,request){
  const {sdk}=snap;
  try{
    if(!(request instanceof Uint8Array)||request.length>131072)invalid();
    let m;
    try{m=sdk.decode(request);}catch{invalid();}
    if(!(m instanceof Map))invalid();
    const result=method==='execute'?await execute(snap,m):
      method==='list-views'?await list(snap,m,slot):
      method==='read-view-source'?await source(snap,m):invalid();
    const encoded=sdk.encode(result);
    if(encoded.length>(method==='execute'?16:1)*1024*1024)tooLarge();
    return encoded;
  }catch(error){
    const reason=problem(sdk,error);
    const value=struct(1);
    value.set(7,sdk.wire.problem.enc(reason));
    return sdk.encode(value);
  }
}
