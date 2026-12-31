// Consume every transition printed by the Blood attachment model and carry
// it out with the shipped SharedFiles code and real SQLite stores. The model
// decides the order. A proposal waits at a gate before each object and
// before its append, so the production code runs one model step at a time.
//
//   node --no-warnings scripts/model-transfers.mjs EDGES [wasm|embedded|native|standalone][:CASE,...]...
import assert from 'node:assert/strict';
import {openEmbedded} from '../lib/embedded.mjs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {loadEngine} from '../lib/node.mjs';
import {SQLiteFileStore,StoredReplica,StoredReplicaLog} from '../lib/replica-store.mjs';
import {SharedFiles} from '../lib/sdk/shared-files.mjs';

const revisionOf=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
// Invalid UTF-8 and NUL. A manifest lists revisions in sorted order.
const contents=[Uint8Array.of(0,255,254,128,10,13,1),Uint8Array.of(255,0,200,7)]
  .sort((a,b)=>revisionOf(a)<revisionOf(b)?-1:1);
const digests=contents.map(revisionOf);
const collection='field',devices=['a','b'];
const blob=i=>({kind:'blob',revision:digests[i],size:contents[i].length,blob_id:digests[i].slice(7),part_size:1048576,id_epoch:0});
const put=(id,path,i,guard)=>({op:'file_put',id,path,content:blob(i),...(guard===undefined?{}:{if_revision:digests[guard]})});
// Each entry lists its author and operations. This table restates the
// scenarios so a mistake in the Blood fixture cannot hide itself.
const scenarios={
  separate:{a:['a',put('one','one.bin',0)],b:['b',put('two','two.bin',1)]},
  'same-path':{a:['a',put('one','photo.bin',0)],b:['b',put('two','photo.bin',1)]},
  'same-bytes':{a:['a',put('one','one.bin',0)],b:['b',put('two','two.bin',0)]},
  replace:{a:['a',put('photo','photo.bin',0)],b:['a',put('photo','photo.bin',1,0)]},
  album:{a:['a',put('album1','album1.bin',0),put('album2','album2.bin',1)]},
  capture:{a:['a',put('one','one.bin',0)]},
  damaged:{a:['a',put('one','one.bin',0)],b:['b',put('two','two.bin',1)]},
};

const graphs=new Map();
for(const line of readFileSync(process.argv[2],'utf8').split('\n')){
  const [tag,name,from,step,reply,to]=line.split(' ');
  if(tag==='transfer-root')graphs.set(name,{root:from,arcs:new Map()});
  if(tag!=='transfer-edge')continue;
  const {arcs}=graphs.get(name);
  if(!arcs.has(from))arcs.set(from,[]);
  arcs.get(from).push({from,step,reply,to});
}
assert.deepEqual([...graphs.keys()].sort(),Object.keys(scenarios).sort(),'incomplete transition export');

function parse(label){
  const [log,shared,...sides]=label.split('/');
  const order=text=>text==='-'?'':text;
  const [a,b]=sides.map(side=>{
    const [known,intent,files,held]=side.split(',');
    return {known:order(known),intent,files:Number(files),held};
  });
  return {log:order(log),shared:Number(shared),a,b};
}

// Cover all edges with few restarts. Prefer an unused edge here, then the
// nearest state that has one. Start a new history when none is reachable.
function tours({root,arcs}){
  const unused=new Map([...arcs].map(([state,list])=>[state,new Set(list)]));
  const nearest=from=>{
    const paths=new Map([[from,[]]]);
    for(const [state,path] of paths){
      if(unused.get(state).size)return path;
      for(const arc of arcs.get(state))if(!paths.has(arc.to))paths.set(arc.to,[...path,arc]);
    }
  };
  const result=[];
  for(;;){
    let state=root;
    const tour=[];
    for(let path;(path=nearest(state));){
      for(const arc of path){tour.push(arc);state=arc.to;}
      const [arc]=unused.get(state);
      unused.get(state).delete(arc);
      tour.push(arc);
      state=arc.to;
    }
    if(!tour.length)break;
    result.push(tour);
  }
  assert([...unused.values()].every(set=>!set.size),'unreachable transitions');
  return result;
}

const chosen=cases=>cases.map(name=>{
  assert(graphs.has(name),'unknown case '+name);
  return [name,graphs.get(name)];
});
const base=resolve(process.env.MDBASE_TEST_DIR??'build');
const crashed=Error('simulated process loss');
const settle=()=>new Promise(done=>setImmediate(done));

class World{
  constructor(engine,name,dir){
    this.engine=engine;this.name=name;this.dir=dir;
    this.log=new StoredReplicaLog(engine,join(dir,'log.sqlite'),{collection});
    this.shared=new SQLiteFileStore(join(dir,'shared.sqlite'));
    this.disks={a:this.open('a'),b:this.open('b')};
    if(name!=='capture')for(const [id,[owner,...ops]] of Object.entries(scenarios[name])){
      const {files,peer}=this.disks[owner];
      for(const op of ops)files.put(op.content.revision,contents[digests.indexOf(op.content.revision)]);
      assert.equal(peer.submit(id,ops).state,'pending');
    }
    if(name==='damaged'){
      const db=new DatabaseSync(join(dir,'shared.sqlite'));
      const wrong=contents[0].slice();wrong[0]^=1;
      db.prepare('INSERT INTO mdb_file_bytes VALUES(?,?)').run(digests[0],wrong);
      db.close();
    }
  }
  open(device){
    return {
      peer:new StoredReplica(this.engine,join(this.dir,device+'.sqlite'),{collection,device}),
      files:new SQLiteFileStore(join(this.dir,device+'.files')),
    };
  }
  shut(device){this.disks[device].peer.close();this.disks[device].files.close();}
  async close(){
    for(const device of devices){await this.drop(device);this.shut(device);}
    this.log.close();this.shared.close();
  }
  // End a gated append without letting it perform another durable write.
  async drop(device){
    const disk=this.disks[device],held=disk.held;
    disk.held=undefined;
    if(held?.gate){
      held.cancel.abort(crashed);
      held.gate.reject(crashed);
      await assert.rejects(held.done,held.recovering?/Stored attachment does not match/:crashed);
    }
  }
  transfer(disk,shared=this.shared,log=this.log){
    return new SharedFiles({revisionOf},this.engine,disk.files,shared,this.log).begin(log);
  }
  // Start the real append. It stops before each object and before the log.
  offer(device,packet){
    const disk=this.disks[device],held={packet,copied:0,sent:false,cancel:new AbortController()};
    const stop=()=>new Promise((resolve,reject)=>{held.gate={resolve,reject};});
    const shared={
      has:async key=>{held.key=key;await stop();return this.shared.has(key);},
      get:key=>this.shared.get(key),
      put:(key,bytes)=>{held.wrote=true;this.shared.put(key,bytes);},
    };
    const log={append:async sent=>{held.ready=true;await stop();return this.log.append(sent);}};
    disk.held=held;
    // Give the error path a separate gate. Stopping before peer.view()
    // leaves the queue untouched and the incoming bytes absent.
    const reader={view:async()=>{held.recovering=true;await stop();return disk.peer.view();}};
    held.done=new SharedFiles({revisionOf},this.engine,disk.files,shared,this.log)
      .begin(log,held.cancel.signal,reader).log.append(packet);
    held.done.catch(()=>{});
  }
  async pass(held){
    const gate=held.gate;
    held.gate=held.wrote=undefined;
    gate.resolve();
    let failure;
    held.done.catch(error=>{failure=error;});
    // Everything behind the gate is synchronous SQLite work and promises.
    for(let i=0;i<20&&!held.gate&&!failure;i++)await settle();
    return failure;
  }
  async fetch(disk){
    // One model step is one new object. Lose the process before the next.
    let count=0;
    const one={
      has:key=>this.shared.has(key),
      put:()=>assert.fail('a download must not publish'),
      get:key=>{if(count++)throw crashed;return this.shared.get(key);},
    };
    const {objects}=disk.peer.view().confirmed;
    const before=digests.filter(key=>disk.files.has(key)).length;
    try{
      const {fetched}=await this.transfer(disk,one).fetch(objects);
      assert.equal(fetched.count,count);
    }catch(error){
      if(error!==crashed)return error.code??error.message;
    }
    const added=digests.filter(key=>disk.files.has(key)).length-before;
    assert(added<=1);
    return added?'copied':'idle';
  }
  async step(name){
    const at=name.lastIndexOf('-'),device=name.slice(at+1),action=name.slice(0,at);
    const disk=this.disks[device],{peer,files,held}=disk;
    switch(action){
      case 'store':{
        const known=files.has(digests[0]);
        files.put(digests[0],contents[0]);
        return known?'present':'stored';
      }
      case 'submit':return peer.submit('a',scenarios.capture.a.slice(1)).state;
      case 'offer':{
        await this.drop(device);
        const {packet,rejected}=peer.offer({limit:1});
        if(rejected.length)return 'rejected';
        if(!packet.entries.length)return 'idle';
        this.offer(device,packet);
        await settle();
        assert(held!==disk.held&&disk.held.gate);
        return 'offered';
      }
      case 'copy-1':case 'copy-2':{
        assert.equal(held.copied,Number(action.at(-1))-1);
        assert.equal(held.ready,undefined);
        const failure=await this.pass(held);
        if(held.recovering)return 'file_mismatch';
        if(failure)throw failure;
        held.copied++;
        return held.wrote?'copied':'present';
      }
      case 'append':{
        assert(held.ready,'append reached before every object was checked');
        // Later appends stand for a duplicate or delayed message.
        if(held.sent)return this.log.append(held.packet).status;
        held.sent=true;
        const gate=held.gate;held.gate=undefined;
        gate.resolve();
        return (await held.done).status;
      }
      case 'read':return peer.receive(this.log.read(peer.head,{limit:1}).packet).status;
      case 'fetch':{
        if(!peer.pending)return this.fetch(disk);
        assert(held?.recovering);
        const before=files.has(digests[1]);
        const error=await this.pass(held);
        assert.match(error.message,/Stored attachment does not match/);
        assert.equal(error.cause,undefined);
        disk.held=undefined;
        return !before&&files.has(digests[1])?'copied':'idle';
      }
      case 'crash':
        await this.drop(device);
        this.shut(device);
        this.disks[device]=this.open(device);
        return 'restored';
      default:assert.fail(name);
    }
  }
  verify(label){
    const want=parse(label),scenario=scenarios[this.name];
    const names=state=>state.entries.map(row=>row.request.id).join('');
    const log=JSON.parse(this.log.serialize());
    const bits=store=>digests.reduce((n,key,i)=>{
      if(!store.has(key))return n;
      if(this.name==='damaged'&&store===this.shared&&i===0)assert.throws(()=>store.get(key));
      else assert.deepEqual(new Uint8Array(store.get(key)),contents[i]);
      return n|1<<i;
    },0);
    assert.equal(names(log),want.log);
    assert.equal(bits(this.shared),want.shared);
    // Independently restate the safety rule from the entries themselves.
    for(const row of log.entries)for(const op of row.request.mutation.ops){
      assert.deepEqual(new Uint8Array(this.shared.get(op.content.revision)),contents[digests.indexOf(op.content.revision)]);
    }
    for(const device of devices){
      const {peer,files,held}=this.disks[device],side=want[device];
      const state=JSON.parse(peer.serialize()),view=peer.view();
      assert.equal(names(state),side.known);
      assert.deepEqual(state.entries,log.entries.slice(0,state.entries.length));
      assert.equal(bits(files),side.files);
      const objects={};
      for(const id of side.known)for(const op of scenario[id].slice(1))objects[op.id]=[op.path,op.content];
      assert.deepEqual(Object.fromEntries(Object.entries(view.confirmed.objects??{}).map(([id,x])=>[id,[x.path,x.content]])),objects);
      const owned=Object.entries(scenario).filter(([,[owner]])=>owner===device).map(([id])=>id);
      const waiting=side.intent==='none'?[]:owned.filter(id=>!side.known.includes(id));
      assert.deepEqual(state.pending.map(row=>row.id),side.intent==='refused'?[]:waiting);
      assert.deepEqual(Object.keys(state.rejected),side.intent==='refused'?waiting:[]);
      if(side.held==='idle')assert.equal(held,undefined);
      else if(side.held==='recovering')assert.equal(held.recovering,true);
      else{
        const [from,done]=side.held.split('+');
        assert.equal(held.packet.base.seq,from==='-'?0:from.length);
        assert.equal(held.copied,Number(done));
      }
    }
  }
}

async function replay(backend,cases){
  const engine=backend==='embedded'?openEmbedded().engine:await loadEngine(backend),started=performance.now();
  let edges=0,steps=0,histories=0,crashes=0;
  for(const [name,graph] of chosen(cases)){
    const seen=new Set();
    for(const tour of tours(graph)){
      const dir=mkdtempSync(join(base,'model-transfer-'));
      const world=new World(engine,name,dir);
      let at=0;
      try{
        world.verify(graph.root);
        for(const arc of tour){
          assert.equal(await world.step(arc.step),arc.reply);
          world.verify(arc.to);
          seen.add(arc);
          at++;steps++;
          if(arc.step.startsWith('crash'))crashes++;
        }
      }catch(error){
        console.error({backend,name,arc:tour[at],trace:tour.slice(0,at).map(arc=>arc.step).join(' ')});
        throw error;
      }finally{await world.close();rmSync(dir,{recursive:true,force:true});}
      histories++;
    }
    assert.equal(seen.size,[...graph.arcs.values()].flat().length);
    edges+=seen.size;
  }
  console.log(backend,cases.length,'cases',{edges,steps,histories,reopened:crashes,seconds:Math.round((performance.now()-started)/1000)});
}

// The standalone program chooses its own steps, so check recovery instead.
// Put its stores in every durable state of the model, as if both processes
// had just died, then require ordinary syncs to finish the exchange.
async function recover(cases){
  const engine=await loadEngine('wasm'),cli=resolve(process.env.MDBASE_PEER_BINARY??'build/mdbase-local');
  const started=performance.now(),names=['log.sqlite','shared.sqlite','a.sqlite','a.files','b.sqlite','b.files'];
  let states=0,calls=0,downloadsWhileBlocked=0;
  const sync=(dir,device,error)=>{
    const input={log:'log.sqlite',files:device+'.files',shared_files:'shared.sqlite'};
    const out=spawnSync(cli,['peer','sync',device+'.sqlite',JSON.stringify(input),'--apply'],{cwd:dir,timeout:30000,encoding:'utf8'});
    calls++;
    assert.ifError(out.error);
    const reply=JSON.parse(out.stdout||out.stderr);
    assert.equal(reply.valid?undefined:reply.error.code,error,out.stdout+out.stderr);
    return reply;
  };
  for(const [name,graph] of chosen(cases)){
    // Drop in-memory proposals. Keep one route to each distinct disk state.
    const durable=label=>label.replace(/,[^,/]+(?=\/|$)/g,',idle');
    const paths=new Map([[graph.root,[]]]),routes=new Map();
    for(const [state,path] of paths){
      if(!routes.has(durable(state)))routes.set(durable(state),path);
      for(const arc of graph.arcs.get(state))if(!paths.has(arc.to))paths.set(arc.to,[...path,arc]);
    }
    for(const [label,path] of routes){
      const dir=mkdtempSync(join(base,'model-recover-')),live=join(dir,'live'),copy=join(dir,'copy');
      mkdirSync(live);mkdirSync(copy);
      const world=new World(engine,name,live);
      try{
        for(const arc of path)assert.equal(await world.step(arc.step),arc.reply);
        if(name==='capture'&&parse(label).a.intent==='none'){
          await world.step('store-a');await world.step('submit-a');
        }
        await world.close();
        for(const file of names)copyFileSync(join(live,file),join(copy,file));
        const stuck=name==='damaged';
        sync(copy,'a',stuck?'file_mismatch':undefined);
        sync(copy,'b');
        sync(copy,'a',stuck?'file_mismatch':undefined);
        // Again with nothing new in the log. This must change nothing.
        const last=stuck?undefined:sync(copy,'a');
        if(last)assert.deepEqual([last.files.fetched.count,last.files.published.count,last.pending],[0,0,0]);
        const log=StoredReplicaLog.open(engine,join(copy,'log.sqlite')),shared=new SQLiteFileStore(join(copy,'shared.sqlite'));
        try{
          const {confirmed}=log.view();
          for(const device of devices){
            const peer=StoredReplica.open(engine,join(copy,device+'.sqlite'),{collection,device});
            const files=new SQLiteFileStore(join(copy,device+'.files'));
            try{
              assert.deepEqual(peer.head,log.head);
              assert.equal(peer.pending,Number(stuck&&device==='a'));
              for(const {content} of Object.values(confirmed.objects??{})){
                assert.deepEqual(new Uint8Array(shared.get(content.revision)),contents[digests.indexOf(content.revision)]);
                assert.deepEqual(new Uint8Array(files.get(content.revision)),contents[digests.indexOf(content.revision)]);
                if(stuck&&device==='a')downloadsWhileBlocked++;
              }
            }finally{peer.close();files.close();}
          }
        }finally{log.close();shared.close();}
      }catch(error){
        console.error({name,label,trace:path.map(arc=>arc.step).join(' ')});
        throw error;
      }finally{await world.close();rmSync(dir,{recursive:true,force:true});}
      states++;
    }
  }
  console.log('standalone',cases.length,'cases',{states,syncs:calls,downloadsWhileBlocked,seconds:Math.round((performance.now()-started)/1000)});
}

const modes=process.argv.slice(3);
for(const mode of modes.length?modes:['wasm','standalone']){
  const [backend,list]=mode.split(':'),cases=list?list.split(','):[...graphs.keys()];
  if(backend==='standalone')await recover(cases);
  else await replay(backend,cases);
}
