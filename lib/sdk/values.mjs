// The SDK exposes exact CBOR maps on its connector and plain objects to
// callers. Keep wide integers intact on the trip through the Blood engine.
export function data(sdk,value) {
  if(value instanceof sdk.Float64)return Number(value);
  if(value instanceof Map)return Object.fromEntries(Array.from(value,([k,v])=>[k,data(sdk,v)]));
  if(Array.isArray(value))return value.map(v=>data(sdk,v));
  if(value instanceof Uint8Array)fail('invalid_request','unsupported_binary_value');
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,data(sdk,v)]));
  return value;
}
export function wireValue(sdk,value){
  if(Array.isArray(value))return value.map(v=>wireValue(sdk,v));
  if(value!==null&&typeof value==='object')return new Map(Object.entries(value).map(([k,v])=>[k,wireValue(sdk,v)]));
  if(typeof value==='number'&&!Number.isSafeInteger(value))return new sdk.Float64(value);
  return value;
}
export class ClientFailure extends Error {
  constructor(code,reason,message=reason??code) {
    super(message);
    this.code=code;
    this.reason=reason;
  }
}
export function fail(...args){throw new ClientFailure(...args);}

export function problem(sdk,error){
  const known=Object.hasOwn(sdk.ERROR_CODES,error?.code);
  const code=known?error.code:'internal';
  const message=error instanceof ClientFailure?error.message:known?error.message:'Cannot execute local collection request';
  const result={code,message:message||code,recovery:sdk.ERROR_CODES[code]};
  if(typeof error?.reason==='string')result.reason=error.reason;
  if(known&&error.details!==undefined)result.details=error.details;
  if(known&&error.issues?.length)result.issues=error.issues.map(issue);
  return result;
}

export function checkResult(result){
  if(!result || result.valid===false||result.error) {
    const error=result?.error??{};
    const reason=error.reason??error.code??'unavailable';
    const map={stale_cursor:['invalid_request','cursor_stale'],invalid_cursor:['invalid_request','cursor_invalid'],
      invalid_query:['invalid_request','invalid_query'],invalid_timezone:['invalid_request','invalid_timezone'],
      unsupported_operation:['upgrade_required','unsupported_operation']};
    const [code,detail]=Object.hasOwn(map,reason)?map[reason]:[error.code??'unavailable',reason];
    const failure=new ClientFailure(code,detail,error.message);
    if(typeof error.detail==='string')failure.detail=error.detail;
    failure.details=error.details;
    failure.issues=result?.issues;
    throw failure;
  }
  return result;
}

// A native import may have arbitrary IDs, including a path. Keep real UUIDs
// intact. In other cases derive a stable UUID from the identity, never the
// current filename. Reject any collision before exposing the view.
export function mappedId(sdk,domain,id) {
  if(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))return id;
  const h=sdk.revisionOf(JSON.stringify(['mdbase-blood/uuid/1',domain,id])).slice(7);
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-');
}
export class Identities {
  #sdk;
  #domain;
  #ids=new Map();
  constructor(sdk,collection,group){
    this.#sdk=sdk;
    this.#domain=[collection,group];
  }
  wire(id){
    const uuid=mappedId(this.#sdk,this.#domain,id);
    const old=this.#ids.get(uuid);
    if(old!==undefined&&old!==id)fail('collection_invalid','identity_collision');
    this.#ids.set(uuid,id);
    return uuid;
  }
  real(id){return this.#ids.get(id)??id;}
}

export function issue(d){
  const {code,severity,message,details,...more}=d;
  const extra={...details,...more};
  return {code:code??'validation',severity:severity==='warning'?'warning':'error',message:message??code??'Invalid record',
    ...(Object.keys(extra).length?{details:extra}:{})};
}
export function only(input,names) {
  return Object.fromEntries(names.filter(k=>input[k]!==undefined).map(k=>[k,input[k]]));
}
