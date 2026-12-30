import {fail,mappedId} from './values.mjs';
import {push} from './live.mjs';

const maxBody=1<<20, maxFrame=12<<10, capacity=16;
const encoder=new TextEncoder();
const size=text=>encoder.encode(text).length;
const roomMethods=new Set(['room_join','room_send','room_leave']);
const presenceMethods=new Set(['presence_join','presence_update','presence_leave','subscribe_presence','unsubscribe_presence']);

function send(c,type,value){
  try{push(c,type,value);}catch{c.port.close();}
}
function members(group,except){
  const others=[];
  for(const c of group.sessions)if(c!==except)others.push({id:c.member,writer:true});
  return others;
}
function announce(record,group,omit){
  for(const c of group.sessions)if(c!==omit){
    send(c,'room_members',{record,members:members(group,c),link:false,writer:true});
  }
}

// The SDK owns the live-document algorithm. This transport relays its opaque
// frames to sessions on ONE connector. Only a confirmed Blood entry advances
// the source shared by all members. Reopening a host starts with that source.
export class LocalRooms {
  #groups=new Map();
  #sessions=new Set();
  #staged=new Map();
  #device;
  constructor(sdk,device){
    this.#device=sdk.wire.target.enc(mappedId(sdk,'device',device));
  }
  connect(sdk,c){
    const session=sdk.wire.target.enc(sdk.uuidv7());
    const member=new Uint8Array(32);
    member.set(this.#device);member.set(session,16);
    Object.assign(c,{member,session,watching:new Set(),present:new Map()});
    this.#sessions.add(c);
  }
  drop(c){
    if(!this.#sessions.delete(c))return;
    for(const record of this.#groups.keys())this.#leave(record,c);
    for(const record of c.present.keys())this.#presence(record);
    c.watching.clear();
    c.present.clear();
  }
  #leave(record,c){
    const group=this.#groups.get(record);
    if(!group?.sessions.delete(c))return;
    if(group.sessions.size)announce(record,group);
    // All ports can close and rejoin with a checkpoint still awaiting its
    // receipt. Its opaque metadata belongs to that pending mutation.
    else this.#groups.delete(record);
  }
  #join(snap,c,record){
    let group=this.#groups.get(record);
    if(!group){
      if(this.#groups.size>=capacity)fail('rate_limited','room_records');
      const head=snap.confirmedHead(record);
      if(!head)fail('not_found','room_not_confirmed');
      if(size(head.body)>maxBody)fail('too_large','room_body');
      group={head,sessions:new Set()};
      this.#groups.set(record,group);
    }
    if(!group.sessions.has(c)){
      if(group.sessions.size>=capacity)fail('rate_limited','room_sessions');
      group.sessions.add(c);
      announce(record,group,c);
    }
    return c.wire.roomJoinResult.enc({member:c.member,writer:true,head:group.head,
      members:members(group,c),link:false});
  }
  #presence(record,only){
    for(const c of this.#sessions){
      if(!c.watching.has(record)||(only&&c!==only))continue;
      const peers=[];
      for(const other of this.#sessions)if(c!==other&&other.present.has(record)){
        peers.push({session:other.session,...other.present.get(record)});
      }
      send(c,'presence',{record,peers});
    }
  }
  handles(method){return roomMethods.has(method)||presenceMethods.has(method);}
  request(snap,c,method,m){
    const record=c.wire.target.dec(m.get(0));
    if(typeof record!=='string')fail('invalid_request','expected_record_id');
    if(roomMethods.has(method)){
      if(!c.features.includes('room-v1'))fail('unavailable','room_not_negotiated');
      if(method==='room_join')return this.#join(snap,c,record);
      if(method==='room_leave'){this.#leave(record,c);return null;}
      const frame=m.get(1),group=this.#groups.get(record);
      if(!group?.sessions.has(c))fail('invalid_request','room_not_joined');
      if(!(frame instanceof Uint8Array))fail('invalid_request','room_frame');
      if(frame.byteLength>maxFrame)fail('too_large','room_frame');
      for(const other of group.sessions)if(other!==c){
        send(other,'room_frame',{record,from:c.member,writer:true,frame});
      }
      return null;
    }
    if(!c.features.includes('presence-v1'))fail('unavailable','presence_not_negotiated');
    switch(method){
    case 'presence_join':
    case 'presence_update':{
      if(method==='presence_update'&&!c.present.has(record))fail('invalid_request','presence_not_joined');
      snap.path(record);
      const state=m.get(1)??null;
      if(snap.sdk.encode(state).length>4096)fail('too_large','presence_state');
      c.present.set(record,{state,lastSeen:Date.now()});
      this.#presence(record);
      break;
    }
    case 'subscribe_presence':c.watching.add(record);this.#presence(record,c);break;
    case 'unsubscribe_presence':c.watching.delete(record);break;
    case 'presence_leave':if(c.present.delete(record))this.#presence(record);break;
    }
    return null;
  }
  async check(snap,c,params){
    const op=params.ops?.[0];
    if(params.ops?.length!==1||op?.kind!=='update'||op.requireLive||!op.bodyEdits?.length||
      !op.ifRevision||params.allowPartial||params.source==='external'||!this.#groups.get(op.id)?.sessions.has(c))
      fail('invalid_request','room_checkpoint');
    if(!(params.room instanceof Uint8Array))fail('invalid_request','room_checkpoint');
    const edits=op.bodyEdits.reduce((n,[,,s])=>n+size(s),0);
    const current=await snap.get(op.id,{document:true});
    if(params.room.length+edits*2+size(current.document)>maxBody)fail('too_large','room_entry');
    if(this.#staged.size>=128)fail('rate_limited','pending_checkpoints');
  }
  captured(id,params){
    this.#staged.set(id,{record:params.ops[0].id,data:params.room.slice()});
  }
  refresh(before,snap){
    const checkpoints=new Map();
    for(const [id,entry] of this.#staged){
      const row=snap.view.receipts[id];
      if(row?.state==='pending')continue;
      this.#staged.delete(id);
      if(row?.state==='confirmed')checkpoints.set(row.seq,entry);
    }
    if(before.view.head.seq===snap.view.head.seq)return;
    for(const [record,group] of this.#groups){
      const key=snap.ids.real(record);
      const seq=Object.hasOwn(snap.view.latest,key)?snap.view.latest[key]:0;
      if(group.head.seq===seq&&Object.hasOwn(snap.view.confirmed.ids,key))continue;
      let head;
      try{head=snap.confirmedHead(record);}catch{/* retire the session and permit a new snapshot */}
      if(!head||size(head.body)>maxBody){
        this.#groups.delete(record);
        for(const c of group.sessions)send(c,'room_end',{record,reason:'removed'});
        continue;
      }
      // A device can receive several ordered entries in a single exchange.
      // Never attribute intermediate frames to the end of that batch.
      const entry={record,seq:head.seq,revision:head.revision};
      const skipped=snap.view.head.seq!==before.view.head.seq+1;
      if(skipped||head.body!==group.head.body)entry.body=head.body;
      const checkpoint=checkpoints.get(head.seq);
      if(skipped)entry.reset=true;
      else if(checkpoint?.record===record)entry.data=checkpoint.data;
      group.head=head;
      for(const c of group.sessions)send(c,'room_entry',entry);
    }
    for(const c of this.#sessions)for(const record of c.present.keys()){
      if(!Object.hasOwn(snap.view.confirmed.ids,snap.ids.real(record))){
        c.present.delete(record);
        this.#presence(record);
      }
    }
  }
}
