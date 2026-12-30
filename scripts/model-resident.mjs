// Replay every transition with the stateful public clients. Reach a state
// through its shortest history without deserializing at each step. Exercise
// all self-loops in one session, including stale deliveries and bad pages.
// The final "restart" actually destroys the clients and reopens checkpoints.
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';
import {wasmReplicas} from 'mdbase-blood/replica-session';

const names=['log','a','b'];
const ids=names.slice(1);
const native={
  openReplica:args=>openReplica({backend:'native',...args}),
  openReplicaLog:args=>openReplicaLog({backend:'native',...args}),
};
async function close(peers){
  for(const p of Object.values(peers))await p.close();
}
async function world(api,scenario,saved){
  const peers={};
  try{
    for(const [index,id] of names.entries()){
      const create=saved?{archive:saved[index]}:{collection:'field'};
      if(!index)peers.log=await api.openReplicaLog(create);
      else {
        if(!saved)create.device=id;
        peers[id]=await api.openReplica(create);
        if(!saved){
          assert.equal((await peers[id].submit(id,scenario.item(id))).state,'pending');
          assert.deepEqual((await peers[id].offer()).packet,scenario.frozen[id]);
        }
      }
    }
    return peers;
  }catch(error){await close(peers);throw error;}
}
async function verify(peers,stage,versions){
  for(const [index,id] of names.entries()){
    const p=peers[id],view=stage.views[index],{visible,confirmed}=view;
    const version=versions[index];
    assert.equal(p.version,version);
    assert.deepEqual(p.head,view.head);
    assert.equal(p.pending,view.pending);
    // Query first so a checkpoint or view cannot repair a stale read cache.
    const paths=Object.keys(visible.files).sort();
    assert.deepEqual((await p.query()).paths,paths);
    for(const path of paths){
      const result=await p.record(path);
      assert.equal(result.document,visible.files[path]);
      assert.equal((await p.lookup(path)).id,result.document);
    }
    for(const owner of ids){
      const wanted=state=>{
        const path=state.ids[owner];
        return path===undefined?undefined:{id:owner,path,document:state.files[path]};
      };
      assert.deepEqual(await p.holder(owner),wanted(visible));
      assert.deepEqual(await p.holder(owner,{confirmed:true}),wanted(confirmed));
      assert.deepEqual(await p.receipt(owner),view.receipts[owner]);
    }
    assert.deepEqual(await p.view(),view);
    assert.equal(await p.serialize(),stage.bytes[index]);
    assert.equal(p.version,version);
  }
}
async function execute({id,action,response},peers,scenario){
  const {log}=peers,peer=peers[id];
  if(action==='push'||action==='delayed'){
    const {packet,rejected}=action==='push'?await peer.offer():{packet:scenario.frozen[id],rejected:[]};
    assert.deepEqual(rejected.map(x=>x.mutation),response==='rejected'?[id]:[]);
    if(packet.entries.length)return (await log.append(packet)).status;
    return rejected.length?'rejected':'idle';
  }
  if(action==='next'||action==='first'){
    const after=action==='first'?scenario.genesis:peer.head;
    const {packet}=await log.read(after,{limit:1});
    const result=await peer.receive(packet);
    assert.equal(result.receipts.length,+(response==='applied'));
    return result.status;
  }
  if(action==='retry'){
    const result=await peer.submit(id,{op:'create',id:'other',path:'Third.md',document:'changed'});
    return result.state;
  }
  assert.equal(action,'corrupt');
  const bad=structuredClone(scenario.frozen[id]);
  bad.entries[0].result='broken';
  await assert.rejects(peer.receive(bad),{name:'ReplicaError',code:response});
  return response;
}

export async function residentWalk(backend,scenario){
  const {nodes,root}=scenario;
  const api=backend==='native'?native:await wasmReplicas(readFileSync('build/mdbase.wasm'));
  let restarts=0,prefix=0,checks=0;
  const covered=new Map();
  async function run(stage,edges){
    let clients=await world(api,scenario);
    let from=root;
    let versions=names.map(id=>clients[id].version);
    try{
      await verify(clients,nodes.get(root),versions);checks++;
      const path=[...stage.prefix,...edges];
      for(const [i,edge] of path.entries()){
        const before=nodes.get(from),after=nodes.get(edge.to);
        assert.equal(edge.from,from);
        let response;
        if(edge.action==='restart'){
          const bytes=[];
          for(const name of names)bytes.push(await clients[name].serialize());
          await close(clients);clients={};
          clients=await world(api,scenario,bytes);
          versions=[0,0,0];restarts++;response='restored';
        }else{
          response=await execute(edge,clients,scenario);
          versions=versions.map((n,j)=>n+Number(after.bytes[j]!==before.bytes[j]));
        }
        assert.equal(response,edge.response);
        await verify(clients,after,versions);checks++;
        from=edge.to;
        if(i<stage.prefix.length){prefix++;continue;}
        assert(!covered.has(edge));
        covered.set(edge,JSON.stringify([edge.action,edge.id,response,from,after.bytes]));
      }
    }finally{await close(clients);}
  }
  for(const [key,stage] of nodes){
    const loops=stage.edges.filter(edge=>edge.to===key);
    assert.equal(loops.at(-1).action,'restart');
    const exits=stage.edges.filter(edge=>edge.to!==key);
    await run(stage,loops);
    for(const exit of exits)await run(stage,[exit]);
  }
  const digest=createHash('sha256');
  for(const {edges} of nodes.values())for(const edge of edges)digest.update(covered.get(edge));
  assert.equal(restarts,nodes.size);
  return {edges:covered.size,digest:digest.digest('hex'),prefix,restarts,checks};
}
