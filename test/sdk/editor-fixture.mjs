// Sole substitution for Editor's SDK testing helper. Its synchronous
// methods execute real Blood plans on the same peer as the SDK connection.
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {i18n} from '@lingui/core';
import {afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {nativeEngine} from '../../lib/native.mjs';
import {wasmEngine} from '../../lib/engine.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {MemoryFileStore,openSdkHost} from '../../lib/sdk.mjs';

// Vite supplies HTTP module URLs in jsdom. Resolve the local binary against
// the isolated test working directory in both the DOM and Node runners.
const binary=resolve('../../build/mdbase');
const backend=process.env.MDBASE_EDITOR_BACKEND??'wasm';
if(!['native','wasm'].includes(backend))throw Error('Unknown test backend '+backend);
const engine=backend==='native'?nativeEngine(binary):await wasmEngine(readFileSync(binary+'.wasm'));
const hosts=new Set();
if(typeof document==='undefined')i18n.loadAndActivate({locale:'en',messages:{}});
afterEach(async()=>{for(const host of hosts)await host.close();hosts.clear();});

export class MemoryReplica {
  constructor({confirmDelayMs,collection=sdk.uuidv7(),capabilities,fileFolders,role,contracts=[],rooms}={}){
    this.collection=collection;
    this.device=sdk.uuidv7();
    this.#initial({files:{},mtimes:{}});
    this.failed=new Map();
    this.blocked=new Map();
    this.seeds=new Map();
    this.seedTime=undefined;
    this.automatic=confirmDelayMs!==null;
    this.contracts=contracts;
    this.rooms=rooms!==false;
    this.grant={...capabilities&&{capabilities},...fileFolders&&{fileFolders},...role&&{role}};
  }
  #initial(initial){
    const options={collection:this.collection,initial};
    this.peer=new Replica(engine,{...options,device:this.device});
    this.other=new Replica(engine,{...options,device:sdk.uuidv7()});
    this.log=new ReplicaLog(engine,options);
  }
  // Test controls at the boundary of the device. All edits and snapshots
  // remain on the actual Blood replica, including in the presence of faults.
  #transport(){
    const owner=this;
    return {
      device:this.device,collection:this.collection,
      serialize:()=>this.peer.serialize(),
      witness:id=>this.peer.witness(id),
      view(){
        const view=owner.peer.view();
        for(const [id,problem] of owner.failed){
          const receipt={mutation:id,state:'rejected',problem};
          view.receipts[id]=view.rejections[id]=receipt;
        }
        view.record_holds=Array.from(owner.blocked,([record,hold])=>{
          const path=view.visible.ids[record];
          return {record,...hold,path,mine:view.visible.files[path],saves:0};
        });
        return view;
      },
      submit(id,...args){
        if(owner.rejection){
          const error=owner.rejection;
          owner.rejection=undefined;
          throw error;
        }
        // Editor sometimes supplies a synthetic type via a mocked description.
        // Install such a declaration on the fixture's independent device too.
        for(const op of [args[0]].flat()){
          if(op.op==='create'&&op.type&&!owner.seeds.has(op.type))owner.seedType(op.type);
        }
        if(owner.stalled&&!owner.peer.pending)owner.awaiting={id,prior:owner.peer.serialize()};
        return owner.peer.submit(id,...args);
      },
      sync(_log,options){
        if(owner.stalled||!owner.automatic)return;
        owner.awaiting=undefined;
        return owner.peer.sync(owner.log,options);
      },
    };
  }
  connector(){
    return {description:this.host.description,open:this.host.open.bind(this.host)};
  }
  stallConfirmations(stalled=true){
    this.stalled=stalled;
    if(!stalled&&this.automatic&&this.host.online)void this.host.sync();
  }
  // A test can inject a decision before sending the first pending offer.
  // Reopen its actual pre-submit snapshot. Never replace any committed entry.
  reject(id,problem){
    if(!this.stalled||!this.awaiting||this.awaiting.id!==id||this.peer.pending!==1)
      throw Error('Only one unsent write can be refused by this fixture');
    const prior=Replica.restore(engine,this.awaiting.prior);
    if(prior.head.hash!==this.peer.head.hash||prior.head.seq!==this.peer.head.seq)throw Error('Unexpected head advance');
    this.peer=prior;
    this.awaiting=undefined;
    this.failed.set(id,problem);
    void this.host.refresh();
  }
  push(send,_event,raw){send(raw);}
  // Never confirm a held local draft to simulate a second device. Only
  // queue this change on the second peer, then read it back on both.
  #submit(op,mtime){
    if(this.peer.pending&&this.host?.online&&this.automatic&&!this.stalled)this.confirmAll();
    const {other,log,peer}=this;
    other.receive(log.read(other.head).packet);
    const receipt=other.submit(sdk.uuidv7(),op,{validation:'warn',clock_ms:mtime});
    if(receipt.state!=='pending')throw Error(JSON.stringify(receipt));
    log.append(other.offer().packet);
    other.receive(log.read(other.head).packet);
    peer.receive(log.read(peer.head).packet);
    const decision=other.receipt(receipt.mutation);
    if(decision.state==='rejected')throw Error(JSON.stringify(decision));
    if(this.host)void this.host.refresh();
  }
  seed({id=sdk.uuidv7(),path,frontmatter={},body='',types=[],mtime=this.seedTime}){
    // Keep timeless fixtures timeless. Timestamped imports can also have
    // an unversioned current sibling, recorded at the import time.
    if(mtime!==undefined)this.seedTime??=Date.now();
    for(const type of types){
      if(!this.seeds.has(type))this.seedType(type);
      // A test's explicit membership must not add fields to a user's YAML.
      if(frontmatter.type!==type){
        const definition=this.seeds.get(type);
        const paths=definition.match.path_glob??[];
        definition.match={path_glob:[...new Set([paths,path].flat())]};
        this.#resource('_types/'+type+'.md',definition,true);
      }
    }
    const document=Object.keys(frontmatter).length?
      '---\n'+Object.entries(frontmatter).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n'+body:body;
    const state=this.peer.view().visible;
    if(!this.peer.head.seq&&!this.peer.pending&&new TextEncoder().encode(document).length>1048576){
      // A pre-existing oversized file can be imported and then shortened.
      // Creating an oversized file via the normal write API is forbidden.
      this.#initial({files:{[path]:document},ids:{[id]:path},mtimes:{[path]:mtime}});
      if(this.host)void this.host.refresh();
    }else if(Object.hasOwn(state.ids,id)||Object.hasOwn(state.tombstones,id)){
      const prior=state.ids[id];
      const base=prior?{path:prior,document:state.files[prior]}:null;
      this.#submit({op:'document',id,base,new:{path,document}},mtime);
    }else this.#submit({op:'create',id,path,frontmatter,body},mtime);
    return this.allRecords.find(row=>row.id===id);
  }
  seedType(name,definition={}){
    const path='_types/'+name+'.md';
    const dialect='json-schema-2020-12';
    const mapping=this.contracts.filter(c=>c.type===name);
    const fields=Object.fromEntries(mapping.flatMap(c=>Object.values(c.fields).map(key=>[key,{}])));
    const values={kind:'mdbase.type',name,version:1,match:{where:{type:name}},...definition};
    values.schema={dialect,value:{type:'object',properties:fields},...values.schema};
    if(mapping.length){
      values.implements=mapping.map(({id,version,fields:paths})=>{
        const record_schema={dialect,value:{type:'object',properties:Object.fromEntries(Object.keys(paths).map(k=>[k,{}]))}};
        this.#resource('_contracts/'+id+'.md',{kind:'mdbase.contract',contract_type:'record',id,version,record_schema});
        return {contract:id,version:'^'+version,fields:paths};
      });
    }
    this.#resource(path,values);
    this.seeds.set(name,values);
    return path;
  }
  seedResource(path,document){
    const files=this.peer.view().visible.files;
    const guard=Object.hasOwn(files,path)?{base_revision:sdk.revisionOf(files[path])}:{must_not_exist:true};
    this.#submit({op:'resource_put',path,document,...guard});
  }
  #resource(path,values,replace=false){
    const document='---\n'+Object.entries(values).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n';
    const guard=replace?{base_revision:sdk.revisionOf(this.peer.view().visible.files[path])}:{must_not_exist:true};
    this.#submit({op:'resource_put',path,document,...guard});
  }
  get allRecords(){
    const {visible:{ids},pending_records}=this.peer.view();
    const db=this.peer.asCollection();
    // A persisted invalid note still has a body and editable fields.
    const page=db.plan({op:'client_read',method:'many',paths:Object.values(ids),include:{body:true}}).results[0];
    return Object.keys(ids).map((id,i)=>{
      const row=page.records[i];
      return {id,...row,pending:Object.hasOwn(pending_records,id),frontmatter:sdk.toValue(row.frontmatter)};
    });
  }
  #id(ref){
    const ids=this.peer.view().visible.ids;
    if(Object.hasOwn(ids,ref))return ref;
    const id=Object.keys(ids).find(key=>ids[key]===ref);
    if(!id)throw Error('Unknown fixture record '+ref);
    return id;
  }
  deleteElsewhere(ref){this.#submit({op:'delete',id:this.#id(ref)});}
  dropConnections(){this.host.disconnect();}
  setOnline(online){
    if(!online)void this.host.goOffline();
    else void this.host.sync();
  }
  failNextWrite(error){this.rejection=Object.assign(Error(error.message),error);}
  editElsewhere(ref,{frontmatter,body}){
    const op={op:'update',id:this.#id(ref)};
    if(body!==undefined)op.body=body;
    if(frontmatter){
      const pairs=Object.entries(frontmatter);
      op.patch=Object.fromEntries(pairs.filter(([,v])=>v!==null));
      op.unset=pairs.filter(([,v])=>v===null).map(([k])=>k);
    }
    this.#submit(op);
  }
  renameElsewhere(ref,to){
    const id=this.#id(ref);
    const from=this.peer.view().visible.ids[id];
    this.#submit({op:'rename',id,from,to,update_refs:true});
  }
  hold(id){
    const hold={id:sdk.uuidv7(),reason:'read_only',since:Date.now()};
    this.blocked.set(id,hold);
    void this.host.refresh();
    return hold.id;
  }
  confirmAll(){
    if(this.peer.pending) {
      const next=this.peer.offer();
      if(next.packet.entries.length)this.log.append(next.packet);
      this.peer.receive(this.log.read(this.peer.head).packet);
    }
    if(this.host)void this.host.refresh();
  }
  async client(options){
    if(this.host)return this.host.client(options);
    // Permission UI tests choose a more limited advertised fixture grant.
    // Preserve the SDK's real encoder. This does not test authorization.
    const api={...sdk,portPair:()=>{
      const [client,host]=sdk.portPair();
      const send=host.send.bind(host);
      host.send=raw=>{
        const frame=sdk.wire.clientFrame.dec(raw);
        if(frame.kind==='push')this.push(send,frame.type,raw);
        else send(raw);
      };
      return [client,host];
    },wire:{...sdk.wire,helloResult:{
      ...sdk.wire.helloResult,enc:value=>sdk.wire.helloResult.enc({...value,grant:{...value.grant,...this.grant}}),
    }}};
    this.host=await openSdkHost(api,engine,this.#transport(),{log:this.log,online:this.automatic,files:new MemoryFileStore(),rooms:this.rooms});
    hosts.add(this.host);
    this.connected=await this.host.client(options);
    return this.connected;
  }
}
