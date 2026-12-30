import {BrowserStoreError} from 'mdbase-blood/browser';

// The browser harness tests real IndexedDB. This adapter logs write sets
// and can pause an otherwise valid write between proposal and commitment.
export function savedFixture(t,host){
  const state=new Map(),writes=[];
  function check(current,prior) {
    if(!current||prior.id!==current.id||prior.version!==current.version)
      throw new BrowserStoreError('concurrent_modification','reopen');
  }
  const store={
    async list(){return [...state.values()].map(s=>structuredClone(s.head));},
    async load(name){
      if(!state.has(name))throw new BrowserStoreError('not_found','missing');
      return structuredClone(state.get(name));
    },
    async publish(expected,head,rows,removed) {
      await this.suspend?.();
      const prev=state.get(head.name);
      if(expected)check(prev?.head,expected);
      else if(prev)throw new BrowserStoreError('already_exists','duplicate');
      const docs=new Map(prev?.rows.map(row=>[row.path,row]));
      for(const path of removed)docs.delete(path);
      for(const row of rows)docs.set(row.path,structuredClone(row));
      writes.push({rows:rows.map(row=>row.path),removed});
      state.set(head.name,{head:structuredClone(head),rows:[...docs.values()].reverse()});
    },
    async remove(info){check(state.get(info.name)?.head,info);state.delete(info.name);},
    async removeMany(infos){
      for(const info of infos)check(state.get(info.name)?.head,info);
      for(const info of infos)state.delete(info.name);
    },
    close(){},
  };
  const library=host(store);
  async function track(p){const db=await p;t.after(()=>db.close());return db;}
  t.after(()=>library.close());
  return {library,writes,store,state,track};
}
