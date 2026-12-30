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
    const options={collection,initial:{files:{}}};
    this.peer=new Replica(engine,{...options,device:sdk.uuidv7()});
    this.other=new Replica(engine,{...options,device:sdk.uuidv7()});
    this.log=new ReplicaLog(engine,options);
    this.automatic=confirmDelayMs!==null;
    this.contracts=contracts;
    this.rooms=!!rooms;
    this.grant={...capabilities&&{capabilities},...fileFolders&&{fileFolders},...role&&{role}};
    const submit=this.peer.submit.bind(this.peer);
    this.peer.submit=(...args)=>{
      if(this.rejection){
        const error=this.rejection;
        this.rejection=undefined;
        throw error;
      }
      return submit(...args);
    };
  }
  // Never confirm a held local draft to simulate a second device. Only
  // queue this change on the second peer, then read it back on both.
  #submit(op){
    const {other,log,peer}=this;
    other.receive(log.read(other.head).packet);
    const receipt=other.submit(sdk.uuidv7(),op,{validation:'warn'});
    if(receipt.state!=='pending')throw Error(JSON.stringify(receipt));
    log.append(other.offer().packet);
    other.receive(log.read(other.head).packet);
    peer.receive(log.read(peer.head).packet);
    const decision=other.receipt(receipt.mutation);
    if(decision.state==='rejected')throw Error(JSON.stringify(decision));
    if(this.host)void this.host.refresh();
  }
  seed({id=sdk.uuidv7(),path,frontmatter={},body='',types=[]}){
    if(types.length===1&&frontmatter.type===undefined)frontmatter={type:types[0],...frontmatter};
    this.#submit({op:'create',id,path,frontmatter,body});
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
    return path;
  }
  #resource(path,values){
    const document='---\n'+Object.entries(values).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n';
    this.#submit({op:'resource_put',path,document,must_not_exist:true});
  }
  get allRecords(){
    const ids=this.peer.view().visible.ids;
    const db=this.peer.asCollection();
    // A persisted invalid note still has a body and editable fields.
    const page=db.plan({op:'client_read',method:'many',paths:Object.values(ids),include:{body:true}}).results[0];
    return Object.keys(ids).map((id,i)=>{
      const row=page.records[i];
      return {id,...row,frontmatter:sdk.toValue(row.frontmatter)};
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
    else if(this.automatic)void this.host.sync();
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
  // This SDK test injects a held-record response. The fixture supplies
  // that one condition, while every document still comes from Blood.
  hold(id){
    const get=this.connected.get.bind(this.connected);
    const hold={id:sdk.uuidv7(),reason:'read_only'};
    this.connected.get=async(...args)=>{
      const row=await get(...args);
      return row.id===id?{...row,state:{...row.state,hold}}:row;
    };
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
    const api=Object.keys(this.grant).length?{...sdk,wire:{...sdk.wire,helloResult:{
      ...sdk.wire.helloResult,enc:value=>sdk.wire.helloResult.enc({...value,grant:{...value.grant,...this.grant}}),
    }}}:sdk;
    this.host=await openSdkHost(api,engine,this.peer,{log:this.log,online:this.automatic,files:new MemoryFileStore()});
    hosts.add(this.host);
    this.connected=await this.host.client(options);
    return this.connected;
  }
}
