// Sole substitution for Editor's SDK testing helper. Its synchronous
// methods execute real Blood plans on the same peer as the SDK connection.
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {i18n} from '@lingui/core';
import {afterEach} from 'vitest';
import {loadEngine} from '../../lib/node.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

const engine=await loadEngine(process.env.MDBASE_EDITOR_BACKEND??'wasm');
const hosts=new Set();
i18n.loadAndActivate({locale:'en',messages:{}});
afterEach(async()=>{for(const host of hosts)await host.close();hosts.clear();});

export class MemoryReplica {
  constructor({confirmDelayMs,collection=sdk.uuidv7()}={}){
    this.collection=collection;
    const options={collection,initial:{files:{}}};
    this.peer=new Replica(engine,{...options,device:sdk.uuidv7()});
    this.log=new ReplicaLog(engine,options);
    this.automatic=confirmDelayMs!==null;
  }
  #submit(op){
    const receipt=this.peer.submit(sdk.uuidv7(),op);
    if(receipt.state!=='pending')throw Error(JSON.stringify(receipt));
    this.confirmAll();
  }
  seed({id=sdk.uuidv7(),path,frontmatter={},body=''}){
    this.#submit({op:'create',id,path,frontmatter,body});
    return this.allRecords.find(row=>row.id===id);
  }
  get allRecords(){
    const view=this.peer.view();
    const db=this.peer.asCollection();
    return Object.entries(view.visible.ids).map(([id,path])=>({id,...db.read(path)}));
  }
  deleteElsewhere(id){this.#submit({op:'delete',id});}
  dropConnections(){this.host.disconnect();}
  editElsewhere(id,values){this.#submit({op:'update',id,...values});}
  renameElsewhere(id,to){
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
    this.host=await openSdkHost(sdk,engine,this.peer,{log:this.log,online:this.automatic});
    hosts.add(this.host);
    this.connected=await this.host.client(options);
    return this.connected;
  }
}
