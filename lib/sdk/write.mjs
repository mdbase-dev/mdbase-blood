import {data,fail,only,problem,wireValue} from './values.mjs';

const names={ifRevision:'if_revision',baseRevision:'base_revision',updateRefs:'update_refs',
  requireLive:'require_live',bodyBase:'body_base',bodyBaseText:'body_base_text',mustNotExist:'must_not_exist'};
const operations=new Set(['create','update','rename','delete','document','conflict_dismiss','file_move','file_delete','resource_put','resource_delete']);
export function mutation(snapshot,params) {
  const sdk=snapshot.sdk;
  if(params.allowPartial||params.mutationIds)fail('upgrade_required','unsupported_submit_mode');
  if(!params.ops?.length)fail('invalid_request','empty_batch');
  const ops=params.ops.map(op=>{
    const {kind,...args}=data(sdk,op);
    if(!operations.has(kind))fail('upgrade_required','unsupported_op');
    const entry={op:kind,...args};
    if(op.id)entry.id=snapshot.ids.real(op.id);
    for(const [from,to] of Object.entries(names)) {
      if(Object.hasOwn(entry,from)){entry[to]=entry[from];delete entry[from];}
    }
    if(kind==='document') {
      const doc=value=>value?{path:value.path,document:value.doc}:null;
      entry.base=doc(op.base);
      entry.new=doc(op.new);
    }
    if(kind==='resource_put'){entry.document=op.doc;delete entry.doc;}
    if(kind==='conflict_dismiss'){
      entry.mutation=snapshot.mutations.real(op.mutation);
      entry.id=snapshot.ids.real(op.record);
      delete entry.record;
    }
    if(op.bodyEdits){
      entry.body_edits=op.bodyEdits.map(([start,end,insert])=>({start,end,insert}));
      delete entry.bodyEdits;
    }
    return entry;
  });
  const id=params.mutationId??sdk.uuidv7();
  const options={...only(params,['timezone','validation','source']),clock_ms:Date.now(),seed:sdk.revisionOf('seed/'+id).slice(7)};
  if(params.conflictMode)options.conflict_mode=params.conflictMode;
  return {id,ops,options};
}
export function affected(snapshot,ops){
  const paths=new Set();
  for(const op of ops){
    if(op.id&&Object.hasOwn(snapshot.view.visible.ids,op.id))paths.add(snapshot.view.visible.ids[op.id]);
  }
  return [...paths];
}

function conflictValue(sdk,part) {
  if(!part||part.missing)return {form:'missing'};
  if(Object.hasOwn(part,'text'))return {form:'text',text:part.text};
  if(Object.hasOwn(part,'value'))return {form:'value',value:wireValue(sdk,part.value)};
  if(part.deleted)return {form:'deleted'};
  fail('upgrade_required','unsupported_conflict');
}
export function conflict(snapshot,entry){
  const {sdk,ids}=snapshot;
  const value={kind:entry.kind,id:ids.wire(entry.id),
    kept:conflictValue(sdk,entry.kept),lost:conflictValue(sdk,entry.lost)};
  if(entry.field!==undefined)value.field=entry.field;
  if(entry.base!==undefined)value.base=conflictValue(sdk,entry.base);
  return value;
}
// A later read can never be used to claim a past receipt wrote those bytes.
// Confirmations carry exact metadata at the write. A client can fill in
// document bytes with get() provided the revision still matches.
export async function witnessed(peer,snapshot,key) {
  const row=snapshot.view.receipts[key];
  if(!row||row.state==='rejected')return receipt(snapshot,row);
  const {receipt:decision,records}=await peer.witness(key);
  const out=receipt(snapshot,decision);
  if(records)out.records=records.map(({id,confirmed_seq,frontmatter,...rest})=>({
    ...rest,id:snapshot.ids.wire(id),frontmatter:wireValue(snapshot.sdk,frontmatter),
    state:{state:decision.state,confirmedSeq:confirmed_seq}
  }));
  return out;
}
export function receipt(snapshot,row) {
  if(!row)fail('not_found','mutation_not_found');
  const out={...only(row,['state','status','seq']),mutation:snapshot.mutations.wire(row.mutation)};
  if(row.problem)out.problem=problem(snapshot.sdk,row.problem);
  if(row.conflicts?.length)out.conflicts=row.conflicts.map(item=>conflict(snapshot,item));
  return out;
}
export async function receiptWithRecords(snapshot,row,ops,include){
  const out=receipt(snapshot,row);
  if(out.state!=='rejected')out.records=await snapshot.many(affected(snapshot,ops),include);
  return out;
}

// Serialize the original captured operations, including filled body bases.
// The SDK may need these after losing the client that issued the write.
function pendingOp(snapshot,op) {
  const {sdk}=snapshot;
  const {op:kind,...args}=op;
  if(kind==='file_put'&&op.content.kind==='blob'){
    const v=op.content;
    const blobId=Uint8Array.from(v.blob_id.match(/../g),part=>Number.parseInt(part,16));
    return {kind,id:snapshot.ids.wire(op.id),path:op.path,
      blob:{plainHash:v.revision,size:v.size,blobId,idEpoch:v.id_epoch,partSize:v.part_size},
      ...op.base&&{base:op.base},...op.if_revision&&{ifRevision:op.if_revision}};
  }
  if(!operations.has(kind))fail('upgrade_required','unsupported_pending_operation');
  const out={kind,...args};
  for(const [to,from] of Object.entries(names)){
    if(Object.hasOwn(args,from)){out[to]=args[from];delete out[from];}
  }
  if(op.id)out.id=snapshot.ids.wire(op.id);
  for(const k of ['patch','frontmatter','add','remove'])if(op[k])out[k]=wireValue(sdk,op[k]);
  if(kind==='document'){
    for(const k of ['base','new']){
      if(op[k])out[k]={path:op[k].path,doc:op[k].document};
      else delete out[k];
    }
  }
  if(kind==='update'&&op.base){
    out.base=op.base.map(field=>Object.hasOwn(field,'observed')
      ?{key:field.key,observed:wireValue(sdk,field.observed)}:{key:field.key});
  }
  if(op.body_edits){
    out.bodyEdits=op.body_edits.map(({start,end,insert})=>[start,end,insert]);
    delete out.body_edits;
  }
  if(kind==='resource_put'){out.doc=op.document;delete out.document;}
  if(kind==='conflict_dismiss'){
    out.mutation=snapshot.mutations.wire(op.mutation);
    out.record=out.id;
    delete out.id;
  }
  return out;
}
export function pendingWrites(snapshot,queue,cursor) {
  let start=0;
  if(cursor!==undefined){
    start=queue.findIndex(r=>r.id===snapshot.mutations.real(cursor))+1;
    if(!start)fail('invalid_request','cursor_stale');
  }
  const rows=queue.slice(start,start+128);
  const page={pending:rows.map(({id,mutation:m})=>{
    const row=snapshot.view.receipts[id];
    if(row?.state!=='pending')fail('unavailable','snapshot_moved');
    return {receipt:receipt(snapshot,row),captured:m.clock_ms??0,ops:m.ops.map(op=>pendingOp(snapshot,op))};
  })};
  if(start+rows.length<queue.length)page.next=snapshot.mutations.wire(rows.at(-1).id);
  return page;
}

export function preflight(engine,snapshot,ops,options) {
  // The same details mode used by the Connect planner reports rewrites
  // and broken links at the operation which actually produced them.
  const result=engine({op:'record_history',state:snapshot.view.visible,
    mutations:[{...options,source:options.source??'api',ops,stage:'submit',details:true}]});
  if(!result.valid)fail('internal','preflight_unavailable');
  const {link_rewrites,broken_links}=result.entries[0].details;
  const link=row=>({record:snapshot.ids.wire(row.id),path:row.path,...(row.field?{field:row.field}:{})});
  return {
    rewrites:link_rewrites.map(r=>({...link(r),from:r.old_value,to:r.new_value})),
    broken:broken_links.map(r=>({...link(r),raw:r.value,target:snapshot.ids.wire(r.target)})),
  };
}
