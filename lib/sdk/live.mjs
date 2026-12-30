import {fail,only} from './values.mjs';

// Room pushes are optional codecs exposed separately by the SDK.
const roomCodecs={room_members:'roomMembersPush',room_frame:'roomFramePush',
  room_entry:'roomEntryPush',room_end:'roomEndPush'};
export function push(connection,type,value){
  const {wire,port}=connection;
  const codec=wire.PUSH_CODECS[type]??wire[roomCodecs[type]];
  port.send(wire.clientFrame.enc({kind:'push',type,payload:codec.enc(value)}));
}

// Compare complete SDK values, including selected fields, links, revisions,
// confirmation and diagnostics. A rename can change another record's links.
export function publishQuery(connection,sub,page) {
  const {wire}=connection;
  const records=page.records;
  const signatures=new Map(records.map(row=>[row.id,connection.hash(wire.recordView.enc(row))]));
  const metadata=only(page,['columns','totalCount','hasMore','diagnostics','groups','view']);
  const meta=connection.hash(wire.queryMetadata.enc(metadata));
  const order=Array.from(signatures.keys());
  const base={sub:sub.id,asOf:page.asOf,complete:page.complete,metadata};
  if(!sub.rows) {
    push(connection,'query_update',{...base,kind:'snapshot',order,added:records});
  } else {
    const added=records.filter(r=>!sub.rows.has(r.id));
    const removed=Array.from(sub.rows.keys()).filter(id=>!signatures.has(id));
    const changed=records.filter(r=>sub.rows.has(r.id)&&sub.rows.get(r.id)!==signatures.get(r.id));
    const moved=order.length!==sub.order.length||order.some((k,i)=>k!==sub.order[i]);
    if(added.length||changed.length||removed.length||moved||meta!==sub.meta) {
      push(connection,'query_update',{...base,kind:'diff',...(moved?{order}:{}),
        ...(added.length?{added}:{}),...(removed.length?{removed}:{}),...(changed.length?{changed}:{})});
    }
  }
  sub.rows=signatures;
  sub.order=order;
  sub.meta=meta;
}

// Each change batch belongs to a single view. A bounded page can end
// inside it. Its cursor identifies both the view and offset, so the next
// page includes the tail even if another write arrived between calls.
export class ChangeFeed {
  #start;
  #batches=[];
  #count=0;
  constructor(start){this.#start=start;}
  record(before,after){
    const rows=[];
    const prior=before.view.visible,next=after.view.visible;
    const set=new Set([...Object.keys(prior.ids),...Object.keys(next.ids)]);
    for(const key of set) {
      const a=Object.hasOwn(prior.ids,key)?prior.ids[key]:undefined;
      const b=Object.hasOwn(next.ids,key)?next.ids[key]:undefined;
      const unchanged=a===b&&prior.files[a]===next.files[b]
        &&before.view.pending_records[key]===after.view.pending_records[key]
        &&before.view.latest[key]===after.view.latest[key]
        &&before.held.get(key)?.id===after.held.get(key)?.id;
      if(unchanged)continue;
      rows.push({id:after.ids.wire(key),path:b??a,kind:b?'put':'remove',entity:'record',version:after.version});
    }
    const oldFiles=prior.objects??{},newFiles=next.objects??{};
    for(const key of new Set([...Object.keys(oldFiles),...Object.keys(newFiles)])){
      const a=Object.hasOwn(oldFiles,key)?oldFiles[key]:undefined;
      const b=Object.hasOwn(newFiles,key)?newFiles[key]:undefined;
      if(a?.path===b?.path&&a?.content.revision===b?.content.revision&&a?.kind===b?.kind
        &&before.view.pending_records[key]===after.view.pending_records[key]
        &&before.view.latest[key]===after.view.latest[key])continue;
      const id=after.ids.wire(key);
      if(a&&a.path!==b?.path)rows.push({id,path:a.path,kind:'remove',entity:'file',version:after.version});
      if(b)rows.push({id,path:b.path,kind:'put',entity:'file',version:after.version});
    }
    this.#batches.push({rows,version:after.version});
    this.#count+=rows.length;
    while(this.#count>8192||this.#batches.length>1024) {
      const {rows,version}=this.#batches.shift();
      this.#count-=rows.length;
      this.#start=version;
    }
  }
  page(after,limit,version) {
    if(!Number.isSafeInteger(limit)||limit<1)fail('invalid_request','invalid_changes');
    const token=after==null?String(this.#start):after;
    const match=typeof token==='string'&&/^(0|[1-9]\d*)(?:[.](\d+))?$/.exec(token);
    if(!match)fail('invalid_request','invalid_cursor');
    const from=Number(match[1]),offset=Number(match[2]??0);
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(offset))fail('invalid_request','invalid_cursor');
    if(from<this.#start||from>version||offset&&from===this.#start)
      return {changes:[],cursor:String(version),reset:true};
    const changes=[];
    let cursor=from;
    for(const batch of this.#batches){
      if(batch.version<from||batch.version===from&&!offset)continue;
      const start=batch.version===from?offset:0;
      if(start>batch.rows.length)fail('invalid_request','invalid_cursor');
      const count=Math.min(batch.rows.length-start,limit-changes.length);
      changes.push(...batch.rows.slice(start,start+count));
      cursor=batch.version;
      if(start+count<batch.rows.length){
        return {changes,cursor:cursor+'.'+(start+count),reset:false};
      }
      if(changes.length===limit)break;
    }
    return {changes,cursor:String(cursor),reset:false};
  }
}
