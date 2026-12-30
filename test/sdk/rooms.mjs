import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {joinRoom} from '@mdbase-dev/sdk/room';
import {loadEngine} from '../../lib/node.mjs';
import {Replica,ReplicaLog} from '../../lib/replica.mjs';
import {ReplicaFolder} from '../../lib/replica-folder.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';

async function until(check){
  const deadline=Date.now()+5000;
  while(!check()){
    assert.ok(Date.now()<deadline,'Waiting for '+check);
    await new Promise(resolve=>setTimeout(resolve,10));
  }
}
const initialBody='First\n';
const doc='---\ntitle: A\n---\n'+initialBody;
const include={body:true,document:true};

for(const backend of (process.env.MDBASE_SDK_BACKENDS??'wasm native').split(' ')){
  const engine=await loadEngine(backend);
  const run=(name,work)=>test(backend+' '+name,{timeout:30000},async t=>{
    const owned=[];
    const own=x=>{owned.push(x);return x;};
    t.after(async()=>{for(const resource of owned.reverse())await resource.close();});
    const collection=sdk.uuidv7(),device=sdk.uuidv7(),id=sdk.uuidv7();
    const initial={files:{'A.md':doc},ids:{[id]:'A.md'},mtimes:{}};
    const options={collection,initial};
    const peer=new Replica(engine,{...options,device});
    const log=new ReplicaLog(engine,options);
    const host=own(await openSdkHost(sdk,engine,peer,{log,rooms:true}));
    const a=own(await host.client()),b=own(await host.client());
    async function enter(client,ended=()=>{}){
      const room=own(await joinRoom(client,id));
      room.listen({changed(){},ended});
      await until(()=>room.status==='live');
      return room;
    }
    await work({a,b,host,peer,log,id,enter,own,device,options});
  });

  run('rejects a stale crossing field update and retains the confirmed value for both clients',async({a,b,peer,log,id})=>{
    const old=await a.get(id);
    const current=await b.get(id);
    const saved=await b.update(current,{patch:{title:'Second'}},{conflictMode:'reject'});
    assert.equal((await saved.confirmed).seq,1);
    await assert.rejects(async()=>{
      const write=await a.update(old,{patch:{title:'First'}},{conflictMode:'reject'});
      await write.confirmed;
    },{code:'conflict',reason:'field'});
    assert.equal(a.ledger.getSnapshot().rejected.at(-1).problem.reason,'field');
    for(const reader of [a,b])assert.equal((await reader.get(id)).frontmatter.title,'Second');
    assert.equal(peer.pending,0);
    assert.equal(peer.head.seq,1);
    assert.deepEqual(peer.head,log.head);
    assert.equal(peer.view().confirmed.files['A.md'],doc.replace('title: A','title: Second'));
  });

  run('two independent rooms converge before a single confirmed Markdown checkpoint',async({a,b,enter,peer,log})=>{
    assert.ok(a.hello.features.includes('room-v1'));
    const left=await enter(a),right=await enter(b);
    left.text.insert(0,'☕ ');
    right.text.insert(5,'!');
    const merged='☕ First!\n';
    await until(()=>[left,right].every(r=>r.text.toString()===merged));
    assert.equal(peer.view().visible.files['A.md'],doc);
    assert.equal(log.head.seq,0);
    await left.flush();
    await until(()=>left.saved&&right.saved);
    assert.equal(log.head.seq,1);
    const restored=Replica.restore(engine,peer.serialize());
    assert.equal(restored.view().confirmed.files['A.md'],doc.replace('First\n',merged));
    assert.equal(restored.pending,0);
  });

  run('presence excludes the caller and disappears with the client',async({a,b,id})=>{
    assert.equal(await a.presence.supported(),true);
    const seen=[];
    const unsubscribe=a.presence.subscribe(id,peers=>seen.push(peers));
    try{
      await a.presence.join(id,{selection:[2,3]});
      await b.presence.join(id,{selection:[0,1]});
      await until(()=>seen.at(-1)?.length===1);
      assert.deepEqual(seen.at(-1)[0].state,{selection:[0,1]});
      assert.equal(seen.at(-1)[0].session.length,16);
      b.presence.update(id,{selection:[3,4]});
      await until(()=>seen.at(-1)?.[0]?.state.selection[0]===3);
      await b.close();
      await until(()=>seen.at(-1)?.length===0);
    }finally{unsubscribe();}
  });

  run('a join reads the confirmed version and follows the real save and deletion',async({a,b,enter,id,host,peer})=>{
    await host.goOffline();
    await a.update(id,{body:'Changed\n'});
    assert.equal(peer.view().visible.files['A.md'].endsWith('Changed\n'),true);
    const ending=[];
    const room=await enter(b,unsaved=>ending.push(unsaved));
    assert.equal(room.text.toString(),initialBody);
    await host.sync();
    await until(()=>room.text?.toString()==='Changed\n');
    await a.update(id,{patch:{title:'Edited'}},{wait:'confirmed'});
    assert.equal(room.text.toString(),'Changed\n');
    await a.delete(id,{wait:'confirmed'});
    await until(()=>ending.length===1);
    assert.deepEqual(ending,[null]);
    assert.equal(room.status,'closed');
    await assert.rejects(()=>joinRoom(b,id),{code:'not_found'});
  });

  run('rejects an unjoined checkpoint and a checkpoint larger than the entry limit',async({a,enter,id,peer,log})=>{
    const record=await a.get(id,{include});
    const ops=[{kind:'update',id,bodyEdits:[[0,0,'x']],bodyBase:sdk.revisionOf(record.body),ifRevision:record.revision}];
    await assert.rejects(()=>a.submit(ops,{room:Uint8Array.of(1)}),{code:'invalid_request',reason:'room_checkpoint'});
    await enter(a);
    await assert.rejects(()=>a.submit(ops,{room:new Uint8Array(1<<20)}),{code:'too_large'});
    assert.equal(peer.view().visible.files['A.md'],doc);
    assert.equal(log.head.seq,0);
  });

  run('an offline checkpoint stays pending and then follows confirmation without a second write',async({a,b,host,enter,peer,log})=>{
    const left=await enter(a),right=await enter(b);
    await host.goOffline();
    left.text.insert(0,'Draft ');
    const done=left.flush();
    await until(()=>peer.pending===1);
    assert.equal(log.head.seq,0);
    assert.equal(peer.view().confirmed.files['A.md'],doc);
    assert.equal(peer.view().visible.files['A.md'],doc.replace('First','Draft First'));
    await host.sync();
    await done;
    await until(()=>left.saved&&right.saved);
    assert.equal(log.head.seq,1);
    assert.equal(right.text.toString(),'Draft First\n');
  });

  test(backend+' SDK reports held folder copies across restart until exact review',{timeout:30000},async()=>{
    const directory=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'../../build','sdk-holds-'));
    const collection=sdk.uuidv7(),options={collection,initial:{files:{}}};
    let folder,host,client;
    const path='Claim.md',file=join(directory,path);
    const create=(id,body)=>({op:'create',id,path,body});
    try{
      const other=new Replica(engine,{...options,device:'winner'});
      const log=new ReplicaLog(engine,options);
      folder=ReplicaFolder.create(engine,directory,{...options,device:'local'});
      other.submit('first',create('book','First'));
      folder.submit('second',create('draft','My text'),{clock_ms:12345});
      await other.sync(log);
      await folder.sync(log);
      folder.close();
      folder=ReplicaFolder.open(engine,directory);
      host=await openSdkHost(sdk,engine,folder,{log});
      client=await host.client();
      const held=await client.listHolds();
      assert.equal(held.length,1);
      assert.equal(held[0].mine,'My text');
      assert.equal(held[0].theirs,'First');
      assert.equal(held[0].since,12345);
      assert.equal(client.status.holds,1);
      const target={path};
      assert.equal((await client.get(target)).state.hold.id,held[0].id);
      const seen=[];
      const stop=client.onHolds(list=>seen.push(list));
      try{
        await until(()=>seen.at(-1)?.length===1);
        writeFileSync(file,'Changed on disk');
        assert.throws(()=>folder.acceptRemote(['second']),{code:'dirty_checkout'});
        assert.equal((await client.listHolds())[0].mine,'My text');
        writeFileSync(file,'My text');
        folder.acceptRemote(['second']);
        await host.refresh();
        await until(()=>seen.at(-1)?.length===0&&client.status.holds===0);
        assert.equal((await client.get(target)).state.hold,undefined);
        assert.equal(readFileSync(file,'utf8'),'First');
      }finally{stop();}
    }finally{
      await client?.close();
      await host?.close();
      folder?.close();
      rmSync(directory,{recursive:true,force:true});
    }
  });
}
