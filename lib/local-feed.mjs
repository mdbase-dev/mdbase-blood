// Match a hosted Collection's bounded change feed. A cursor belongs to
// one open handle. Reopening starts with no per-ID announcements, even
// when the identity table can be reused.
import {randomBytes} from 'node:crypto';

const limit=1000,windowSize=10000,seenSize=8192;
const decimals=value=>/^\+?\d+$/.test(value)&&value.length<=32;

export class ChangeFeed {
  #epoch=randomBytes(8).readBigUInt64LE();
  #version=0;
  #events=[];
  #low=0;
  #announced=new Map();

  append(old,delta,touched=[]) {
    const visible=new Map();
    for(const row of touched)visible.set(row.id,row);
    for(const row of delta.put)visible.set(row.id,row);
    for(const id of delta.remove)visible.set(id,{id,path:old.get(id)?.path??''});
    const version=this.#version+1;
    this.#version+=2;
    let index=0;
    for(const id of [...visible.keys()].sort()){
      const {path,revision}=visible.get(id);
      const fingerprint=(revision??'removed')+'\0'+path;
      if(this.#announced.get(id)===fingerprint)continue;
      if(this.#announced.size>=seenSize&&!this.#announced.has(id))this.#announced.clear();
      this.#announced.set(id,fingerprint);
      const change={id,path,kind:revision?'put':'remove'};
      this.#events.push({version,index:index++,change});
    }
    if(this.#events.length>windowSize){
      const excess=this.#events.length-windowSize;
      this.#low=this.#events[excess-1].version;
      this.#events.splice(0,excess);
    }
  }
  since(value) {
    const cursor=this.#epoch+':'+this.#version;
    if(typeof value!=='string')return {cursor,reset:false,changes:[]};
    const [key,version,offset,extra]=value.split(':',4);
    const at=Number(version),inside=offset!==undefined;
    if(extra!==undefined||!decimals(key)||BigInt(key)!==this.#epoch||!decimals(version)||
      at<this.#low||at>this.#version||inside&&(at===this.#low||!decimals(offset)||BigInt(offset)>18446744073709551615n))
      return {cursor,reset:true,changes:[]};
    const changes=[];
    let last;
    for(const event of this.#events){
      if(event.version<at||event.version===at&&(!inside||event.index<=Number(offset)))continue;
      if(changes.length===limit) {
        const end=last.version===event.version?':'+last.index:'';
        return {cursor:this.#epoch+':'+last.version+end,reset:false,changes};
      }
      changes.push({...event.change});
      last=event;
    }
    return {cursor,reset:false,changes};
  }
}
