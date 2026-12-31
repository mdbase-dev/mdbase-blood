// In-process connector for the public @mdbase-dev/sdk/thin-client entry.
// The caller owns the peer and log. This is a trusted local interface,
// with no listener, remote identity, account, or authorization boundary.
import {formatReply,parse} from './engine.mjs';
import {Replica} from './replica.mjs';
import {contractQuery,contractRecord} from './sdk/contracts.mjs';
import {choose} from './sdk/holds.mjs';
import {LocalRooms} from './sdk/rooms.mjs';
import {ClientSnapshot} from './sdk/read.mjs';
import {SharedFiles} from './sdk/shared-files.mjs';
import {ClientFiles,fileMethods} from './sdk/files.mjs';
export {MemoryFileStore} from './sdk/files.mjs';
import {ChangeFeed,publishQuery,push} from './sdk/live.mjs';
import {readBases} from './sdk/bases.mjs';
import {validate} from './sdk/validate.mjs';
import {planTypePack} from './sdk/packs.mjs';
import {describe,describeTyping,newType,getResource,listResources} from './sdk/catalog.mjs';
import {conflict,mutation,pendingWrites,preflight,receipt,receiptWithRecords,witnessed} from './sdk/write.mjs';
import {data,fail,mappedId,problem} from './sdk/values.mjs';

const features=new Set(['submit-external-source-v1','contract-query-order-v1','contract-query-order-mtime-v1','validate-page-v1',
  'bases-row-properties-v1','bases-discovery-unreadable-v1']);
const sample=()=>Date.now()*1024;
let lastVersion=0;
function version(){return lastVersion=Math.max(sample(),lastVersion+1);}

export async function openSdkHost(sdk,engine,peer,options={}) {
  if(typeof sdk?.connect!=='function'||!sdk.wire?.clientFrame||typeof engine!=='function'||
      typeof peer?.submit!=='function'||!peer.device)throw TypeError('Provide the thin-client module, Blood engine and an open device');
  const host=new LocalConnector(sdk,engine,peer,options);
  await host.refresh();
  return host;
}

class LocalConnector {
  #sdk;#peer;#engine;#log;#snap;#epoch;#feed;#online;
  #work=Promise.resolve();
  #closed=false;
  #conns=new Set();
  #nextSub=1;
  #pending=new Set();
  #error;
  #scheduled;
  #files;
  #shared;
  #rooms;
  description='mdbase-blood';
  constructor(sdk,engine,peer,{log,online=!!log,files,sharedFiles,rooms=false}){
    this.#sdk=sdk;
    this.#peer=peer;
    this.#engine=engine;
    this.#log=log;
    if(rooms)this.#rooms=new LocalRooms(sdk,peer.device);
    this.#files=new ClientFiles(files,peer);
    if(sharedFiles!==undefined)this.#shared=new SharedFiles(sdk,engine,files,sharedFiles,log);
    this.#online=!!log&&online;
    this.collection=mappedId(sdk,'collection',peer.collection);
  }

  client(options={}){
    return this.#sdk.connect({app:{name:'mdbase-blood',version:'1'},reconnect:false,...options,connector:this});
  }
  get online(){return this.#online;}
  get lastSyncError(){return this.#error;}

  #queue(operation){
    const result=this.#work.then(()=>{
      if(this.#closed)fail('unavailable','host_closed');
      return operation();
    });
    this.#work=result.catch(()=>{});
    return result;
  }
  disconnect(){
    for(const session of Array.from(this.#conns)){
      this.#drop(session);
      session.port.close();
    }
  }
  async close(){
    this.#closed=true;
    clearTimeout(this.#scheduled);
    this.disconnect();
    await this.#work;
    this.#files.close();
  }
  #drop(connection){
    this.#conns.delete(connection);
    this.#rooms?.drop(connection);
    connection.streams.clear();
    for(const waiter of Array.from(this.#pending))if(waiter.connection===connection)waiter.finish();
  }

  #status(){
    const {head,pending,conflicts}=this.#snap.view;
    return {mode:'synced',confirmedThrough:head.seq,headKnown:head.seq,pending,holds:this.#snap.holds.length,
      unresolved:conflicts.length,connection:this.online?'online':'offline',incidents:[]};
  }
  #statusChanged(){for(const c of this.#conns)if(c.status)push(c,'status',this.#status());}
  #conflicts(){
    const snap=this.#snap;
    return snap.view.conflicts.map(item=>({mutation:snap.mutations.wire(item.mutation),seq:item.seq,conflict:conflict(snap,item.conflict)}));
  }

  async #refresh() {
    const peer=this.#peer,at=peer.version;
    const view=await peer.view();
    const epoch=formatReply([view.head,view.pending,view.receipts,view.deferred,view.held,view.record_holds]);
    if(this.#snap&&this.#epoch===epoch)return;
    const before=this.#snap;
    const bound=typeof peer.plan==='function'&&Number.isSafeInteger(at)&&at===peer.version;
    const readPlan=bound?async operation=>{
      if(at!==peer.version)return;
      const result=await peer.plan(operation,{ifVersion:at});
      if(result.version===at)return result.results?.[0];
    }:undefined;
    const snap=new ClientSnapshot(this.#sdk,this.#engine,peer.collection,view,version(),readPlan);
    this.#snap=snap;
    this.#epoch=epoch;
    if(!before){this.#feed=new ChangeFeed(snap.version);return;}
    this.#feed.record(before,snap);
    this.#rooms?.refresh(before,snap);
    for(const c of this.#conns){
      try{
        if(c.status)push(c,'status',this.#status());
        if(c.conflicts)push(c,'conflicts',this.#conflicts());
        if(c.holds)push(c,'holds',snap.holds);
        if(c.changes)push(c,'changes',this.#feed.page(String(before.version),8192,snap.version));
        for(const sub of c.subs.values())publishQuery(c,sub,await snap.query(sub.query,sub.include,c.timezone));
        for(const key of c.follow){
          const row=view.receipts[key];
          if(row&&row.state!=='pending'){
            c.follow.delete(key);
            push(c,'receipt',await witnessed(this.#peer,snap,key));
          }
        }
      }catch{
        // Never report a committed write as refused because a subscriber
        // disconnected. Its next connection reads an authoritative snapshot.
        this.#drop(c);
        c.port.close();
      }
    }
    for(const waiter of Array.from(this.#pending)) {
      const row=view.receipts[waiter.key];
      if(row&&row.state!=='pending')waiter.finish();
    }
  }
  refresh(){return this.#queue(()=>this.#refresh());}

  async #exchange(options){
    if(!this.#log)fail('unavailable','log_required');
    const transfer=this.#shared?.begin(this.#log,options?.signal,this.#peer);
    let refreshed=false;
    try {
      const report=await this.#peer.sync(transfer?.log??this.#log,options);
      if(transfer){
        await this.#refresh();
        refreshed=true;
        report.files=await transfer.fetch(this.#snap.view.confirmed.objects);
      }
      this.#error=undefined;
      this.#online=true;
      return report;
    }catch(error){
      this.#online=false;
      this.#error=error;
      throw error;
    }finally{
      const prior=this.#snap;
      if(!refreshed)await this.#refresh();
      if(prior===this.#snap)this.#statusChanged();
    }
  }
  sync(options){return this.#queue(()=>this.#exchange(options));}
  goOffline(){return this.#queue(()=>{this.#online=false;this.#statusChanged();});}

  open(hello,signal){
    return this.#queue(async()=>{
      signal?.throwIfAborted();
      await this.#refresh();
      const sdk=this.#sdk,{wire}=sdk;
      const first=wire.clientFrame.dec(hello);
      if(first.kind!=='request'||first.method!=='hello')fail('invalid_request','hello');
      const request=wire.helloParams.dec(first.params);
      const offered=request.versions.filter(v=>v.major===1&&v.minor<=3);
      if(!offered.length)throw sdk.mdbaseError('upgrade_required','The local host requires API 1.0 through 1.3');
      const [client,port]=sdk.portPair();
      const negotiated=(request.features??[]).filter(f=>features.has(f)||
        (!!this.#rooms&&(f==='room-v1'||f==='presence-v1')));
      const result=wire.helloResult.enc({
        version:{major:1,minor:Math.max(...offered.map(v=>v.minor))},
        runtimeVersion:'mdbase-blood/1',sem:{major:1,minor:0},collection:this.collection,
        grant:{role:'editor',capabilities:['collection.read','records.create','records.edit','records.delete','definitions.manage']},
        status:this.#status(),features:negotiated,
      });
      const c={wire,port,features:negotiated,streams:new Map(),subs:new Map(),follow:new Set(),timezone:request.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone,
        hash:value=>sdk.revisionOf(sdk.encode(value))};
      const slot={};
      const bases=(method,bytes,signal)=>{
        const request=new Uint8Array(bytes);
        return this.#queue(async()=>{
          if(signal?.aborted)throw sdk.mdbaseError('cancelled','Bases read cancelled');
          if(!this.#conns.has(c))throw sdk.mdbaseError('unavailable','Original session closed');
          return readBases(this.#snap,slot,method,request);
        }).finally(()=>request.fill(0));
      };
      client.readAppBases=(bytes,signal)=>bases('execute',bytes,signal);
      client.readAppBasesDiscovery=bases;
      this.#conns.add(c);
      this.#rooms?.connect(sdk,c);
      port.onclose=()=>this.#drop(c);
      port.onframe=raw=>this.#receive(c,raw);
      return {port:client,helloResponse:wire.clientFrame.enc({kind:'response',id:first.id,result})};
    });
  }
  #send(c,packet){
    if(!this.#conns.has(c))return;
    try{c.port.send(c.wire.clientFrame.enc(packet));}catch{this.#drop(c);c.port.close();}
  }
  async #receive(c,raw){
    let frame;
    try{
      frame=c.wire.clientFrame.dec(raw);
      if(frame.kind!=='request')fail('invalid_request','frame');
      const answer=await this.#queue(async()=>{
        const result=await this.#dispatch(c,frame);
        if(result?.waiter)result.waiter.request=frame.id;
        return result;
      });
      // No serial queue lock while waiting for confirmation or a timeout.
      const result=answer?.deferred?await answer.deferred:answer;
      this.#send(c,{kind:'response',id:frame.id,result:result??null});
    }catch(error){
      if(frame?.kind==='request')this.#send(c,{kind:'response',id:frame.id,problem:problem(this.#sdk,error)});
      else {this.#drop(c);c.port.close();}
    }
  }
  #wait(c,key,timeout,pack) {
    let waiter;
    const deferred=new Promise((resolve,reject)=>{
      const row=waiter={connection:c,key,finish:(cancelled=false)=>{
        clearTimeout(row.timer);
        this.#pending.delete(row);
        if(cancelled)reject(Object.assign(Error('Request cancelled'),{code:'cancelled'}));
        else try{resolve(pack(this.#snap));}catch(error){reject(error);}
      }};
      this.#pending.add(row);
      if(timeout!==undefined)row.timer=setTimeout(row.finish,Math.min(Number(timeout),2147483647));
    });
    return {waiter,deferred};
  }
  // A local acknowledgement precedes exchange. A disconnected log leaves
  // the published local queue intact. An explicit sync can retry it later.
  #schedule(){
    if(!this.#online||this.#scheduled!==undefined)return;
    this.#scheduled=setTimeout(()=>{
      this.#scheduled=undefined;
      this.#queue(()=>this.#online?this.#exchange():undefined).catch(error=>{this.#error=error;});
    },0);
  }
  async #submit(c,request){
    const {sdk}=this.#snap,{wire:w}=sdk;
    const params=w.submitParams.dec(request);
    if(params.room!==undefined){
      if(!c.features.includes('room-v1'))fail('upgrade_required','room_not_negotiated');
      await this.#rooms.check(this.#snap,c,params);
    }
    const {ops,options,id}=mutation(this.#snap,params);
    if(params.wait==='published')fail('upgrade_required','publication_unavailable');
    if(params.dryRun) {
      const preview=Replica.restore(this.#engine,await this.#peer.serialize());
      const row=preview.submit(id,ops,options);
      const snap=new ClientSnapshot(sdk,this.#engine,this.#peer.collection,preview.view(),this.#snap.version);
      const previewReceipt=await receiptWithRecords(snap,row,ops,params.include);
      if(row.state!=='rejected')previewReceipt.preflight=preflight(this.#engine,this.#snap,ops,options);
      return w.submitResult.enc([previewReceipt]);
    }
    const prior=Object.hasOwn(this.#snap.view.receipts,id);
    const first=await this.#peer.submit(id,ops,options);
    if(!prior&&params.room!==undefined&&first.state==='pending')this.#rooms.captured(id,params);
    await this.#refresh();
    const pack=async snap=>w.submitResult.enc([await witnessed(this.#peer,snap,id)]);
    if(first.state==='pending'){
      this.#schedule();
      if(params.wait==='confirmed')return this.#wait(c,id,undefined,pack);
      c.follow.add(id);
      if(!prior)return w.submitResult.enc([await receiptWithRecords(this.#snap,first,ops,params.include)]);
    }
    return pack(this.#snap);
  }

  async #dispatch(c,{method,params}){
    if(!this.#conns.has(c))fail('unavailable','client_closed');
    const snap=this.#snap;
    const {sdk}=snap,{wire:w}=sdk;
    const m=params??new Map();
    const target=()=>w.target.dec(m.get(0));
    const include=()=>m.has(1)?w.include.dec(m.get(1)):{};
    if(this.#rooms?.handles(method))return this.#rooms.request(snap,c,method,m);
    if(fileMethods.has(method)){
      return this.#files.request(snap,c,method,m,async(id,op)=>{
        const row=await this.#peer.submit(id,op,{clock_ms:Date.now()});
        await this.#refresh();
        if(row.state==='pending'){
          c.follow.add(id);
          this.#schedule();
        }
        return receipt(this.#snap,row);
      });
    }
    switch(method) {
    case 'cancel':
      for(const waiter of this.#pending)if(waiter.connection===c&&waiter.request===m.get(0))waiter.finish(true);
      return null;
    case 'get_status':return w.syncStatus.enc(this.#status());
    case 'subscribe_status':c.status=true;return null;
    case 'validate':return validate(snap,m);
    case 'plan_type_pack_v1':return planTypePack(snap,m);
    case 'get_contract_v1':return contractRecord(snap,m,false);
    case 'map_contract_write_v1':return contractRecord(snap,m,true);
    case 'query_contract_v1':return contractQuery(snap,m,c.timezone);
    case 'describe':return describe(snap,m.get(0)===true);
    case 'describe_typing':return describeTyping(snap,m.get(0),m.get(1));
    case 'new_type_file':return newType(snap,m.get(0));
    case 'get_resource':return getResource(snap,m.get(0));
    case 'list_resources':return listResources(snap,m);
    case 'list_pending':{
      const {pending}=parse(await this.#peer.serialize());
      return w.listPendingResult.enc(pendingWrites(snap,pending??[],m.has(0)?target():undefined));
    }
    case 'get':return w.recordView.enc(await snap.get(target(),include()));
    case 'backlinks':return w.backlinksResult.enc(await snap.backlinks(target(),include(),m.get(2),m.get(3)));
    case 'resolve_links':return w.resolveLinksResult.enc(await snap.resolveLinks(m.get(0),m.get(1)));
    case 'query':
    case 'subscribe':{
      if(m.has(2))fail('upgrade_required','contract_query_unavailable');
      const query=data(sdk,m.get(0)??new Map());
      const fields=include();
      const result=await snap.query(query,fields,c.timezone);
      if(method==='query')return w.queryResult.enc(result);
      const sub={id:this.#nextSub++,query,include:fields};
      c.subs.set(sub.id,sub);
      publishQuery(c,sub,result);
      return new Map([[0,sub.id]]);
    }
    case 'unsubscribe':c.subs.delete(m.get(0));return null;
    case 'changes':{
      const page=this.#feed.page(m.get(0),m.get(1)??1000,snap.version);
      if(m.get(2))c.changes=true;
      return w.changesResult.enc(page);
    }
    case 'submit':return this.#submit(c,m);
    case 'receipt':
    case 'await':{
      const key=snap.mutations.real(target());
      const pack=async now=>w.receipt.enc(await witnessed(this.#peer,now,key));
      if(method==='await'&&snap.view.receipts[key]?.state==='pending')return this.#wait(c,key,m.get(1),pack);
      return pack(snap);
    }
    case 'list_conflicts':{
      const id=m.has(0)?target():undefined;
      return this.#conflicts().filter(e=>!id||e.conflict.id===id).map(e=>w.conflictEntry.enc(e));
    }
    case 'subscribe_conflicts':c.conflicts=true;return null;
    case 'resolve_hold':{
      const {id,submitted}=await choose(this.#peer,snap,m);
      await this.#refresh();
      if(!submitted)return w.receipt.enc({mutation:id,state:'confirmed'});
      if(submitted.state==='pending'){
        c.follow.add(submitted.mutation);
        this.#schedule();
      }
      return w.receipt.enc(receipt(this.#snap,submitted));
    }
    case 'subscribe_holds':c.holds=true;push(c,'holds',snap.holds);return null;
    case 'list_holds':return snap.holds.map(row=>w.hold.enc(row));
    default:fail('upgrade_required','unsupported_method','The local Blood connector does not implement '+method);
    }
  }
}
