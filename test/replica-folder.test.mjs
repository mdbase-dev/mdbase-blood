import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,mkdtempSync,renameSync,copyFileSync,unlinkSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {loadEngine} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
import {StoredReplicaLog} from 'mdbase-blood/replica-store';

const wasm=await loadEngine('wasm'),native=await loadEngine('native');
const collection='field',device='first';
const path='Trip.md',file='First\nMiddle\nLast\n';
const save=(root,name,content)=>writeFileSync(join(root,name),content);
const read=(root,name=path)=>readFileSync(join(root,name),'utf8');
const exists=(root,name=path)=>existsSync(join(root,name));
const create=(id,body)=>({op:'create',id,path:'Claim.md',body});

function workspace(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','folders-'));
  const left=join(root,'left'),right=join(root,'right');
  mkdirSync(left);mkdirSync(right);
  const hosts=new Set();
  const keep=host=>{hosts.add(host);return host;};
  t.after(()=>{
    try{for(const host of hosts)host.close();}
    finally{rmSync(root,{recursive:true,force:true});}
  });
  return {left,right,root,keep};
}
function pair(t,one,two){
  const space=workspace(t),{left,right,root,keep}=space;
  save(left,path,file);save(left,'Index.md','[[Trip]]\n');
  const a=keep(ReplicaFolder.create(one,left,{device,collection}));
  const initial=a.initial;
  const id=Object.keys(initial.ids).find(id=>initial.ids[id]===path);
  const b=keep(ReplicaFolder.create(two,right,{device:'second',collection,initial}));
  const log=keep(new StoredReplicaLog(two,join(root,'orders.sqlite'),{collection,initial}));
  return {...space,id,a,b,log};
}

for(const [label,one,two] of [['native',native,wasm],['WASM',wasm,native]]){
  test(label+' two ordinary editors move a file and edit disjoint lines across restarts',async t=>{
    const {a,b,id,left,right,keep,log}=pair(t,one,two);
    assert.ok(id);
    assert.equal(read(right),file);
    assert.throws(()=>ReplicaFolder.open(two,left),{code:'already_hosted'});
    renameSync(join(left,path),join(left,'Creek.md'));
    save(left,'Creek.md',file.replace('First','Start'));
    save(right,path,file.replace('Last','Finish'));
    assert.deepEqual(a.view().dirty.sort(),['Creek.md',path].sort());
    const source=a.capture().mutation;
    const other=b.capture().mutation;
    assert.equal(a.capture(),undefined);
    a.close();b.close();
    const restarted=keep(ReplicaFolder.open(two,left));
    const tablet=keep(ReplicaFolder.open(one,right));
    assert.equal(restarted.pending,1);
    await restarted.sync(log);
    await tablet.sync(log);
    await restarted.sync(log);
    for(const [peer,folder] of [[restarted,left],[tablet,right]]){
      assert.equal(peer.receipt(source).seq,1);
      assert.equal(peer.receipt(other).seq,2);
      assert.equal(peer.pending,0);
      assert.equal(exists(folder),false);
      assert.equal(read(folder,'Creek.md'),'Start\nMiddle\nFinish\n');
      assert.equal(peer.view().confirmed.ids[id],'Creek.md');
      assert.deepEqual(peer.view().dirty,[]);
    }
    assert.equal(tablet.receipt(other).status,'merged');
    assert.deepEqual(tablet.view().visible,restarted.view().confirmed);
    assert.equal(restarted.capture(),undefined);
  });
  test(label+' a guarded API rename rewrites links and preserves unrelated disk content',async t=>{
    const {a,b,id,left,right,log}=pair(t,one,two);
    save(left,'Local.txt','never exchanged');
    save(right,'.hidden.md','still here');
    const note=a.asCollection().read(path);
    const receipt=a.submit('rename',{op:'rename',id,from:path,to:'Map/Start.md',if_revision:note.revision,update_refs:true});
    assert.equal(receipt.state,'pending');
    assert.equal(read(left,'Index.md'),'[[Start]]\n');
    assert.equal(exists(left),false);
    await a.sync(log);await b.sync(log);
    assert.equal(read(right,'Index.md'),'[[Start]]\n');
    assert.equal(read(right,'Map/Start.md'),file);
    assert.equal(read(right,'.hidden.md'),'still here');
    assert.equal(exists(right,'Local.txt'),false);
    assert.equal(read(left,'Local.txt'),'never exchanged');
    assert.equal(b.view().confirmed.ids[id],'Map/Start.md');
    save(right,'Outside.md','local');
    assert.equal(b.capture().state,'pending');
    await b.sync(log);await a.sync(log);
    assert.equal(read(left,'Outside.md'),'local');
    unlinkSync(join(left,'Outside.md'));
    await a.sync(log);await b.sync(log);
    assert.equal(exists(right,'Outside.md'),false);
  });
  test(label+' a rejected pending create cannot overwrite the losing copy without review',async t=>{
    const {a,b,right,log,keep}=pair(t,one,two);
    a.submit('win',create('a','confirmed text'));
    b.submit('lose',create('b','private draft'));
    await a.sync(log);
    const report=await b.sync(log);
    assert.deepEqual(report.written,[]);
    assert.deepEqual(report.held.map(r=>r.mutation),['lose']);
    assert.equal(read(right,'Claim.md'),'private draft');
    assert.equal(b.view().confirmed.files['Claim.md'],'confirmed text');
    b.close();
    const again=keep(ReplicaFolder.open(one,right));
    assert.equal(read(right,'Claim.md'),'private draft');
    assert.throws(()=>again.submit('new',create('c','lost')),{code:'checkout_held'});
    assert.throws(()=>again.acceptRemote(['other']),{code:'wrong_rejections'});
    save(right,'Claim.md','newer outside edit');
    assert.throws(()=>again.acceptRemote(['lose']),{code:'dirty_checkout'});
    assert.equal(read(right,'Claim.md'),'newer outside edit');
    save(right,'Claim.md','private draft');
    assert.deepEqual(again.acceptRemote(['lose']),['Claim.md']);
    assert.equal(read(right,'Claim.md'),'confirmed text');
    assert.deepEqual(again.view().held,[]);
    const lost=again.view().rejections.lose.request.mutation.ops[0];
    assert.equal(lost.body,'private draft');
    again.submit('rescue',{...lost,path:'Recovered.md'});
    await again.sync(log);await a.sync(log);
    assert.equal(a.view().visible.files['Recovered.md'],'private draft');
  });
  test(label+' a disk change during readback survives and merges on retry',async t=>{
    const {a,b,left,right,log}=pair(t,one,two);
    save(left,path,file.replace('First','North'));
    await a.sync(log);
    const transport={
      read:(...args)=>{
        assert.throws(()=>b.close(),{code:'sync_in_progress'});
        const result=log.read(...args);
        save(right,path,file.replace('Last','South'));
        return result;
      },
    };
    await assert.rejects(b.sync(transport),{code:'dirty_checkout'});
    assert.equal(read(right),file.replace('Last','South'));
    assert.equal(b.head.seq,1);
    assert.deepEqual(b.view().dirty,[path]);
    await b.sync(log);await a.sync(log);
    assert.equal(read(left),'North\nMiddle\nSouth\n');
    assert.equal(read(right),read(left));
  });
  test(label+' a symlink replacing a record cannot silently send a deletion',async t=>{
    const {a,left,log,root}=pair(t,one,two);
    const elsewhere=join(root,'external.md');
    save(root,'external.md','private replacement');
    unlinkSync(join(left,path));
    symlinkSync(elsewhere,join(left,path));
    await assert.rejects(a.sync(log));
    assert.equal(log.head.seq,0);
    assert.equal(log.view().visible.files[path],file);
    assert.equal(read(root,'external.md'),'private replacement');
    unlinkSync(join(left,path));
    save(left,path,file);
    assert.equal(a.capture(),undefined);
    assert.equal(a.pending,0);
  });
  test(label+' refuse an outside catalog edit and preserve a neighboring note',async t=>{
    const {a,left,log}=pair(t,one,two);
    save(left,'mdbase.yaml','not valid: [');
    save(left,path,'changed');
    await assert.rejects(a.sync(log),e=>['outside_catalog_edit','collection_invalid'].includes(e.code));
    assert.equal(read(left),'changed');
    assert.equal(log.head.seq,0);
    assert.equal(a.pending,0);
    unlinkSync(join(left,'mdbase.yaml'));
    await a.sync(log);
    assert.equal(log.head.seq,1);
    assert.equal(log.view().confirmed.files[path],'changed');
  });
}

test('reject nonempty targets, nested collections, private path aliases and a copied checkout',t=>{
  const {left,right,keep,root}=workspace(t);
  save(left,path,file);
  assert.throws(()=>ReplicaFolder.create(wasm,left,{device,collection,initial:{files:{}}}),{code:'nonempty_checkout'});
  assert.equal(read(left),file);
  mkdirSync(join(left,'vault'));save(left,'vault/mdbase.yaml','');
  assert.throws(()=>ReplicaFolder.create(wasm,left,{device,collection}),{code:'nested_collection'});
  unlinkSync(join(left,'vault/mdbase.yaml'));
  const first=keep(ReplicaFolder.create(wasm,left,{device,collection}));
  assert.throws(()=>ReplicaFolder.create(wasm,right,{device,collection,initial:{files:{'.mdbase/private.md':'x'}}}),
    {code:'invalid_path'});
  assert.equal(exists(right,'.mdbase/private.md'),false);
  first.close();
  const alias=join(root,'link');
  symlinkSync(left,alias);
  assert.throws(()=>ReplicaFolder.open(native,alias));
  const moved=join(root,'moved');
  renameSync(left,moved);
  assert.throws(()=>ReplicaFolder.open(native,moved),{code:'wrong_directory'});
});

test('do not apply a stale database or a damaged checkout marker',t=>{
  const {left,keep,root}=workspace(t);
  const peer=keep(ReplicaFolder.create(native,left,{device,collection}));
  const dir=join(left,'.mdbase','blood-replica');
  const db=join(dir,'peer.sqlite');
  copyFileSync(db,join(root,'old.sqlite'));
  peer.submit('write',create('a','new'));
  peer.close();
  copyFileSync(join(root,'old.sqlite'),db);
  assert.throws(()=>ReplicaFolder.open(wasm,left),{code:'stale_database'});
  const marker=JSON.parse(read(dir,'checkout.json'));
  marker.payload.disk.files['Claim.md']='stale';
  save(dir,'checkout.json',JSON.stringify(marker));
  assert.throws(()=>ReplicaFolder.open(wasm,left),{code:'invalid_checkout'});
  assert.equal(read(left,'Claim.md'),'new');
});

for(const [label,one,two] of [['native',native,wasm],['WASM',wasm,native]]){
  for(const what of ['attachment','file and descendant']){
    test(label+' refuses a '+what+' page before committing an unrepresentable folder head',async t=>{
      const {left,keep}=workspace(t);
      save(left,path,file);
      const folder=keep(ReplicaFolder.create(one,left,{collection,device}));
      const options={collection,initial:folder.initial};
      const writer=new Replica(two,{...options,device:'other'}),log=new ReplicaLog(two,options);
      const valid={op:'create',id:'first',path:'Visit.md',document:'Visit\n'};
      assert.equal(writer.submit('initial',valid).state,'pending');
      const op=what==='attachment'?JSON.parse(readFileSync('examples/files.json','utf8')).mutations[1].ops[0]:
        {op:'create',id:'second',path:'Visit.md/nested.md',document:'Other\n'};
      assert.equal(writer.submit('second',op,{clock_ms:42}).state,'pending');
      await writer.sync(log);
      assert.equal(log.head.seq,2);
      const problem={code:what==='attachment'?'unsupported_folder_seed':'path_obstructed'};
      const before=folder.serialize();
      await assert.rejects(folder.sync(log),problem);
      assert.equal(folder.serialize(),before);
      assert.equal(exists(left,'Visit.md'),false);
      assert.equal(read(left),file);
      folder.close();
      const db=keep(ReplicaFolder.open(two,left));
      assert.equal(db.serialize(),before);
      // A previous valid page may commit. Recovery must be able to
      // install it while keeping the rejected successor out of SQLite.
      await assert.rejects(db.sync(log,{limit:1}),problem);
      assert.equal(db.head.seq,1);
      db.close();
      const next=keep(ReplicaFolder.open(one,left));
      assert.equal(next.head.seq,1);
      assert.equal(read(left,'Visit.md'),'Visit\n');
      assert.equal(read(left),file);
      await assert.rejects(next.sync(log),problem);
      assert.equal(next.head.seq,1);
    });
  }
}
