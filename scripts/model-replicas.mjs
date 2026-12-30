// Independently enumerate the exchange graph through the packaged clients.
// State identity includes all three serialized archives. Compare every
// original decision and both kinds of read with a two-item reference log.
import {residentWalk} from './model-resident.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {loadEngine} from 'mdbase-blood/node';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';

const actions=['push','delayed','retry','next','first','corrupt'];
const devices=['a','b'];
const steps=[...actions.flatMap(action=>devices.map(id=>[action,id])),['restart','a']];
const archive=group=>[group.log,group.a,group.b].map(x=>x.serialize());

async function walk(backend,engine,shared) {
  const path=id=>shared?'Note.md':id==='a'?'Alice.md':'Bob.md';
  const item=id=>({op:'create',id,path:path(id),document:id});
  const options={collection:'field'};
  const group={log:new ReplicaLog(engine,options)};
  const frozen={}, genesis=group.log.head;
  for(const device of devices) {
    const peer=group[device]=new Replica(engine,{...options,device});
    assert.equal(peer.submit(device,item(device)).state,'pending');
    frozen[device]=peer.offer().packet;
  }
  const restore=([log,a,b])=>({
    log:ReplicaLog.restore(engine,log),a:Replica.restore(engine,a),b:Replica.restore(engine,b)
  });
  const first={order:'',a:0,b:0,refused:[]};
  const serialize=state=>JSON.stringify(state);
  const seen=new Map([[serialize(first),archive(group)]]);
  const full=new Set([serialize(archive(group))]);
  const queue=[[first,archive(group),0]];
  const node=(clients,bytes,prefix)=>({bytes,prefix,edges:[],views:[clients.log,clients.a,clients.b].map(p=>p.view())});
  const root=serialize(first);
  const nodes=new Map([[root,node(group,seen.get(root),[])]]);
  const digest=createHash('sha256');
  let edges=0,depth=0;
  function check(endpoints,state) {
    for(const id of ['log',...devices]) {
      const peer=endpoints[id],view=peer.view(),isLog=id==='log';
      const order=state.order.slice(0,isLog?undefined:state[id]);
      assert.equal(peer.head.seq,order.length);
      assert.equal(peer.pending,+(!isLog&&!order.includes(id)&&!state.refused.includes(id)));
      const docs={},ids={},receipts={};
      for(const [index,owner] of [...order].entries()) {
        assert(!Object.hasOwn(docs,path(owner)));
        docs[path(owner)]=owner;
        ids[owner]=path(owner);
        receipts[owner]={state:'confirmed',seq:index+1,mutation:owner,
          ...owner===id?{status:'applied',conflicts:[]}:{}};
      }
      assert.deepEqual(view.confirmed.files,docs);
      assert.deepEqual(view.confirmed.ids,ids);
      const blocked=peer.pending && Object.hasOwn(docs,path(id));
      if(peer.pending) {
        receipts[id]={mutation:id,state:'pending'};
        if(!blocked) {
          docs[path(id)]=id;
          ids[id]=path(id);
        }
      } else if(state.refused.includes(id)) {
        receipts[id]={mutation:id,state:'rejected',problem:{code:'conflict',reason:'path_taken'}};
        assert.deepEqual(view.rejections[id].request,frozen[id].entries[0].request);
      }
      assert.deepEqual(view.receipts,receipts);
      assert.deepEqual(view.visible.files,docs);
      assert.deepEqual(view.visible.ids,ids);
      assert.deepEqual(view.pending_records,peer.pending&&!blocked?{[id]:id}:{});
      assert.deepEqual(view.deferred.map(x=>x.mutation),blocked?[id]:[]);
      assert.deepEqual(view.conflicts,[]);
      if(order===state.order) assert.deepEqual(peer.head,endpoints.log.head);
    }
  }
  check(group,first);
  for(const [previous,bytes,n] of queue) {
    depth=Math.max(n,depth);
    for(const [action,id] of steps) {
      const peers=restore(bytes),peer=peers[id],log=peers.log;
      const next=structuredClone(previous);
      const {order,refused}=next,known=order.slice(0,next[id]);
      const submitted=known.includes(id),rejected=refused.includes(id);
      let response;
      if(action==='push'||action==='delayed') {
        const old=action==='delayed';
        const {packet,rejected:failed}=old?{packet:frozen[id],rejected:[]}:peer.offer();
        const lose=!old&&!submitted&&!rejected&&shared&&known.length>0;
        assert.deepEqual(failed.map(x=>x.mutation),lose?[id]:[]);
        if(lose) refused.push(id);
        const send=old||(!submitted&&!rejected&&!lose);
        assert.equal(packet.entries.length,+send);
        if(send) {
          const slot=old?0:known.length;
          const wanted=slot===order.length?'applied':order[slot]===id?'unchanged':'head_moved';
          response=log.append(packet).status;
          assert.equal(response,wanted);
          if(response==='applied') next.order+=id;
        } else response=lose?'rejected':'idle';
      } else if(action==='next'||action==='first') {
        const seenBefore=action==='first'?genesis:peer.head;
        const {packet}=log.read(seenBefore,{limit:1});
        const count=+(seenBefore.seq<order.length&&seenBefore.seq===known.length);
        const received=peer.receive(packet);
        assert.equal(received.receipts.length,count);
        response=received.status;
        assert.equal(response,count?'applied':'unchanged');
        next[id]+=count;
      } else if(action==='retry') {
        response=peer.submit(id,{op:'create',id:'other',path:'Third.md',document:'changed'}).state;
        assert.equal(response,submitted?'confirmed':rejected?'rejected':'pending');
      } else if(action==='corrupt') {
        const bad=structuredClone(frozen[id]);
        bad.entries[0].result='broken';
        response=known.length?'diverged':'replay_mismatch';
        assert.throws(()=>peer.receive(bad),{name:'ReplicaError',code:response});
      } else response='restored';
      check(peers,next);
      edges++;
      const key=serialize(next),saved=archive(peers);
      digest.update(serialize([action,id,response,key,saved]));
      const from=serialize(previous),stage=nodes.get(from);
      const edge={action,id,response,from,to:key};
      stage.edges.push(edge);
      if(seen.has(key)) assert.deepEqual(saved,seen.get(key));
      else {
        assert(!full.has(serialize(saved)));
        full.add(serialize(saved));
        seen.set(key,saved);
        nodes.set(key,node(peers,saved,[...stage.prefix,edge]));
        queue.push([next,saved,n+1]);
      }
    }
  }
  const result={shared,states:seen.size,edges,depth};
  assert.deepEqual(result,shared?{shared,states:13,edges:169,depth:4}:{shared,states:21,edges:273,depth:6});
  const reference=digest.digest('hex');
  const live=await residentWalk(backend,{nodes,root,genesis,frozen,item});
  assert.equal(live.digest,reference);
  assert.equal(live.edges,edges);
  console.log(backend+' resident shared='+shared+' restarts='+live.restarts+' prefix='+live.prefix+' checks='+live.checks);
  return {...result,digest:reference};
}

let previous;
for(const backend of ['wasm','native']) {
  const engine=await loadEngine(backend);
  const results=[];
  for(const shared of [false,true])results.push(await walk(backend,engine,shared));
  if(previous) assert.deepEqual(results,previous);
  previous=results;
  for(const r of results) console.log(backend+' exchange shared='+r.shared+' states='+r.states+
    ' edges='+r.edges+' depth='+r.depth+' digest='+r.digest);
}
