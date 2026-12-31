import {Collection} from '../collection.mjs';
import {formatReply,parse} from '../engine.mjs';
import {Identities,checkResult,fail,issue,mappedId,only,wireValue} from './values.mjs';

export function continuation(token,binding='') {
  return 'b1:'+formatReply({token,binding});
}

export function readOptions(request,binding='') {
  if(!request||typeof request!=='object'||Array.isArray(request))fail('invalid_request','invalid_query');
  const {cursor,...query}=request;
  for(const reserved of ['op','after','clock','files','seed','now']) {
    if(Object.hasOwn(query,reserved))fail('invalid_request','invalid_query');
  }
  if(cursor!==undefined) {
    if(typeof cursor!=='string'||!cursor.startsWith('b1:')||cursor.length>1048576)fail('invalid_request','cursor_invalid');
    let envelope;
    try{envelope=parse(cursor.slice(3));}catch{fail('invalid_request','cursor_invalid');}
    if(!envelope?.token||envelope.binding!==binding)fail('invalid_request','cursor_stale');
    query.after=envelope.token;
  }else query.clock=new Date(Date.now()).toISOString();
  query.limit??=100;
  return query;
}

// All reads in one response (including query rows) belong to one immutable
// accepted state. No follow-up per-record queries or path-based IDs.
export class ClientSnapshot {
  #db;
  #readPlan;
  #engine;
  #confirmed;
  #byPath=new Map();
  fileIds=new Map();
  holds=[];
  held=new Map();
  #media;
  #unresolved=new Map();
  constructor(sdk,engine,collection,view,version,readPlan) {
    this.#readPlan=readPlan;
    this.sdk=sdk;
    this.#engine=engine;
    this.view=view;
    this.version=version;
    this.ids=new Identities(sdk,collection,'record');
    this.mutations=new Identities(sdk,collection,'mutation');
    for(const {id,record,...entry} of view.record_holds??[]){
      // SDK 0.9 has no not_logged wire reason. The rejected batch
      // conflicted, but nobody deleted this newly created file.
      if(entry.reason==='not_logged')entry.reason='conflict';
      const key=mappedId(sdk,'hold',id);
      this.holds.push({...entry,id:key});
      this.held.set(record,{id:key,reason:entry.reason});
    }
    for(const [id,path] of Object.entries(view.visible.ids))this.#byPath.set(path,this.ids.wire(id));
    for(const id of Object.keys(view.visible.tombstones??{}))this.ids.wire(id);
    for(const [id,file] of Object.entries(view.visible.objects??{}))this.fileIds.set(file.path,this.ids.wire(id));
    for(const id of Object.keys(view.visible.file_tombstones??{}))this.ids.wire(id);
    for(const id of Object.keys(view.receipts))this.mutations.wire(id);
    for(const item of view.conflicts) {
      const id=item.conflict?.id??item.id;
      this.#unresolved.set(id,(this.#unresolved.get(id)??0)+1);
    }
    this.#media=new Collection(engine,{});
  }
  async execute(request){
    // An open replica can reuse its record index and ranked result between
    // pages. An out-of-band write may have advanced that session. Never mix
    // a newer document with the IDs or receipt frontier of this snapshot.
    const planned=await this.#readPlan?.(request);
    if(planned!==undefined)return checkResult(planned);
    const {files,mtimes}=this.view.visible;
    const db=this.#db??=new Collection(this.#engine,files,{mtimes});
    if(request.op==='client_read'&&this.fileIds.size)request.file_paths=[...this.fileIds.keys()];
    return checkResult(db.plan(request).results[0]);
  }
  confirmedHead(target){
    const key=this.ids.real(target),state=this.view.confirmed;
    if(!Object.hasOwn(state.ids,key))return;
    this.#confirmed??=new Collection(this.#engine,state.files,{mtimes:state.mtimes});
    const request={op:'client_read',method:'get',path:state.ids[key],include:{body:true}};
    const {body,revision}=checkResult(this.#confirmed.plan(request).results[0]).record;
    return {seq:Object.hasOwn(this.view.latest,key)?this.view.latest[key]:0,body,revision};
  }
  recordId(path) {
    const id=this.#byPath.get(path);
    if(!id)fail('collection_invalid','record_without_id');
    return id;
  }
  path(target){
    const path=typeof target==='string'?this.view.visible.ids[this.ids.real(target)]:target?.path;
    if(!this.#byPath.has(path))fail('not_found','record_not_found');
    return path;
  }
  read(method,fields) {
    return this.execute({...fields,method,op:'client_read'});
  }
  filePage(paths,fields={}){
    const request={...fields,paths,method:'file_page',op:'client_read'};
    return checkResult(this.#media.plan(request).results[0]);
  }
  resolve(value){
    if(value.kind!=='record')return value;
    const target=this.#byPath.get(value.path);
    if(target)return {...value,target};
    const file=this.fileIds.get(value.path);
    return file?{...value,kind:'file',target:file}:{kind:'not_found'};
  }
  link(row){return {...row,resolution:this.resolve(row.resolution)};}
  record(row){
    const id=this.recordId(row.path);
    const key=this.ids.real(id);
    const unresolved=this.#unresolved.get(key);
    const state={state:Object.hasOwn(this.view.pending_records,key)?'pending':'confirmed',
      confirmedSeq:Object.hasOwn(this.view.latest,key)?this.view.latest[key]:0};
    if(unresolved)state.unresolved=unresolved;
    if(this.held.has(key))state.hold=this.held.get(key);
    const result={...only(row,['path','types','revision','body','document','mtime']),id,state};
    for(const name of ['frontmatter','effective','values']) {
      if(row[name]!==undefined)result[name]=wireValue(this.sdk,row[name]);
    }
    if(row.diagnostics)result.diagnostics=row.diagnostics.map(issue);
    if(row.links)result.links=row.links.map(link=>this.link(link));
    return result;
  }
  async get(target,include){
    const out=await this.read('get',{path:this.path(target),include});
    return this.record(out.record);
  }
  async many(paths,include){
    if(!paths.length)return [];
    return (await this.read('many',{paths,include})).records.map(row=>this.record(row));
  }
  async backlinks(target,include,limit=128,cursor){
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000)fail('invalid_request','invalid_page');
    const path=this.path(target);
    const stamp=i=>this.sdk.revisionOf(JSON.stringify(['backlinks',path,this.version,include,i]));
    let start=0;
    if(cursor!==undefined){
      const [,pos,hash]=/^l1[.]([0-9]+)[.](sha256:[0-9a-f]{64})$/.exec(cursor)??[];
      if(!pos||!Number.isSafeInteger(+pos))fail('invalid_request','invalid_cursor');
      start=Number(pos);
      if(stamp(start)!==hash)fail('invalid_request','cursor_stale');
    }
    const out=await this.read('backlinks',{path,include});
    const matches=out.backlinks.slice(start,start+limit);
    const page={complete:true,asOf:this.version,backlinks:matches.map(({record,links})=>({
      record:this.record(record),links:links.map(link=>this.link(link))
    }))};
    if(start+matches.length<out.backlinks.length)page.cursor='l1.'+(start+limit)+'.'+stamp(start+limit);
    return page;
  }
  async resolveLinks(path,links){
    const out=await this.read('resolve_links',{path,links});
    return {complete:true,asOf:this.version,resolutions:out.resolutions.map(value=>this.resolve(value))};
  }
  async query(request,include,session_timezone) {
    const binding=String(this.version);
    const query=readOptions(request,binding);
    const out=await this.read('query',{query,include,session_timezone});
    const result={complete:true,asOf:this.version,records:out.records.map(row=>this.record(row)),
      totalCount:out.meta.total_count,hasMore:out.meta.has_more,diagnostics:out.diagnostics.map(issue)};
    if(out.meta.next_cursor)result.cursor=continuation(out.meta.next_cursor,binding);
    if(query.select)result.columns=query.select.map(entry=>typeof entry==='string'?entry:entry.name);
    return result;
  }
}
