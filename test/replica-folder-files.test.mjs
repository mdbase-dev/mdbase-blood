import {test} from 'node:test';
import {write as standalone} from './standalone-checkout.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,mkdtempSync,renameSync,unlinkSync,symlinkSync,linkSync,
  chmodSync,statSync,readdirSync,utimesSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {loadEngine} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';
import {SQLiteFileStore,StoredReplicaLog} from 'mdbase-blood/replica-store';

const wasm=await loadEngine('wasm'),native=await loadEngine('native');
const engines={native,wasm};
const collection='test',device='client';
const revision=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const png=Buffer.from([0x89,0x50,0,0xff,0xfe,10,13,0,1]),next=Buffer.from([0,1,2,0xff]),third=Buffer.from('plain but not a note');
const note='See ![[photo.png]]\n';
const save=(root,name,data)=>{mkdirSync(dirname(join(root,name)),{recursive:true});writeFileSync(join(root,name),data);};
const read=(root,name)=>readFileSync(join(root,name));
const exists=(root,name)=>existsSync(join(root,name));
const marker=root=>JSON.parse(read(root,'.mdbase/blood-replica/checkout.json'));
const idOf=(peer,path,state='visible')=>{
  const {objects={}}=peer.view()[state];
  return Object.keys(objects).find(id=>objects[id].path===path);
};
const token=(peer,path)=>peer.view().visible.objects[idOf(peer,path)].content.revision;
const put=(id,path,bytes)=>({op:'file_put',id,path,content:{kind:'blob',revision:revision(bytes),size:bytes.length,
  blob_id:revision(bytes).slice(7),id_epoch:0,part_size:1048576}});

function space(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','folder-files-'));
  const left=join(root,'left'),right=join(root,'right');
  mkdirSync(left);mkdirSync(right);
  const hosts=new Set(),keep=host=>{hosts.add(host);return host;};
  t.after(()=>{
    try{for(const host of hosts)host.close();}
    finally{rmSync(root,{recursive:true,force:true});}
  });
  return {root,left,right,keep,sharedFiles:keep(new SQLiteFileStore(join(root,'shared.sqlite')))};
}
function pair(t,one,two){
  const site=space(t),{left,right,root,keep}=site;
  save(left,'Trip.md',note);save(left,'photo.png',png);save(left,'data/raw.bin',next);
  const a=keep(ReplicaFolder.create(one,left,{device,collection,attachments:true}));
  const {initial}=a;
  const log=keep(new StoredReplicaLog(two,join(root,'log.sqlite'),{collection,initial}));
  const b=keep(ReplicaFolder.create(two,right,{device:'second',collection,initial,attachments:true}));
  return {...site,a,b,log,initial};
}
const flush=async(log,sharedFiles,...peers)=>{for(const peer of peers)await peer.sync(log,{sharedFiles});};

for(const [label,one,two] of [['native',native,wasm],['WASM',wasm,native]]){
  test(label+' a blocked upload still receives another device’s confirmed attachment',async t=>{
    const {a,b,left,right,log,sharedFiles}=pair(t,one,two);
    await a.publishInitial(sharedFiles);
    await flush(log,sharedFiles,b);
    save(left,'mine.png',third);
    save(right,'theirs.png',Buffer.from('Another'));
    await flush(log,sharedFiles,b);
    const damaged={
      has:key=>key===revision(third)||sharedFiles.has(key),
      get:key=>key===revision(third)?Buffer.alloc(third.length):sharedFiles.get(key),
      put:()=>assert.fail('must not replace a damaged shared row')
    };
    await assert.rejects(a.sync(log,{sharedFiles:damaged}),{code:'file_mismatch'});
    assert.equal(a.pending,1);
    assert.equal(log.head.seq,1);
    assert.deepEqual(a.view().missing,[]);
    assert.deepEqual(Buffer.from(a.attachment(revision(Buffer.from('Another')))),Buffer.from('Another'));
    await flush(log,sharedFiles,a,b);
    assert.equal(log.head.seq,2);
    assert.deepEqual(read(right,'mine.png'),third);
    assert.deepEqual(read(left,'theirs.png'),Buffer.from('Another'));
  });
  test(label+' a join waits for its bytes, then installs one complete snapshot',async t=>{
    const {a,b,right,left,log,sharedFiles,keep}=pair(t,one,two);
    const {payload}=marker(left);
    assert.equal(payload.format,'mdbase-blood/checkout/2');
    assert.deepEqual(Object.keys(payload.disk).sort(),['assets','file_ids','files','ids','object_ids']);
    assert.equal(JSON.stringify(payload.disk.assets['photo.png']),JSON.stringify({revision:revision(png),size:png.length}));
    assert.equal(payload.disk.object_ids[idOf(a,'photo.png')],'photo.png');
    assert.deepEqual(Object.keys(payload.disk.file_ids).sort(),['Trip.md','data/raw.bin','photo.png']);
    assert.deepEqual(b.view().missing,['data/raw.bin','photo.png']);
    assert.equal(exists(right,'Trip.md'),false);
    await assert.rejects(b.sync(log),{code:'file_store_required'});
    await assert.rejects(b.publishInitial(sharedFiles),{code:'file_missing'});
    await assert.rejects(b.sync(log,{sharedFiles}),{code:'file_missing'});
    assert.equal(exists(right,'Trip.md'),false);
    b.close();
    const waiting=ReplicaFolder.inspect(one,right).view;
    assert.deepEqual(waiting.missing,['data/raw.bin','photo.png']);
    assert.deepEqual(waiting.missing_files,[
      {path:'data/raw.bin',revision:revision(next),size:next.length},
      {path:'photo.png',revision:revision(png),size:png.length},
    ]);
    assert.equal(exists(right,'Trip.md'),false);
    const again=keep(ReplicaFolder.open(one,right));
    assert.deepEqual(await a.publishInitial(sharedFiles),{count:2,bytes:png.length+next.length});
    assert.deepEqual(await a.publishInitial(sharedFiles),{count:0,bytes:0});
    const result=await again.sync(log,{sharedFiles});
    assert.deepEqual(result.files.fetched,{count:2,bytes:png.length+next.length});
    assert.deepEqual(result.written.sort(),['Trip.md','data/raw.bin','photo.png']);
    assert.deepEqual(read(right,'photo.png'),png);
    assert.deepEqual(read(right,'data/raw.bin'),next);
    assert.deepEqual(again.view().missing,[]);
    assert.deepEqual(again.view().dirty,[]);
    assert.equal(again.capture(),undefined);
    again.close();
    const {view}=ReplicaFolder.inspect(two,right);
    assert.deepEqual([view.attachments,view.missing,view.dirty],[true,[],[]]);
    const last=keep(ReplicaFolder.open(two,right));
    assert.deepEqual((await last.sync(log,{sharedFiles})).files.fetched,{count:0,bytes:0});
  });
  test(label+' offline edits, moves, additions and deletions of notes and files converge',async t=>{
    const {a,b,left,right,log,sharedFiles,keep}=pair(t,one,two);
    await a.publishInitial(sharedFiles);
    await b.sync(log,{sharedFiles});
    const photo=idOf(a,'photo.png');
    chmodSync(join(right,'photo.png'),0o640);
    mkdirSync(join(left,'art'));
    renameSync(join(left,'photo.png'),join(left,'art/map.png'));
    unlinkSync(join(left,'data/raw.bin'));
    save(left,'empty.dat','');save(left,'clip.txt',third);
    save(left,'Trip.md','See ![[map.png]]\n');
    assert.deepEqual(a.view().dirty.sort(),['Trip.md','art/map.png','clip.txt','data/raw.bin','empty.dat','photo.png']);
    const {mutation}=a.capture();
    assert.equal(a.pending,1);
    a.close();
    const restarted=keep(ReplicaFolder.open(two,left));
    assert.deepEqual((await restarted.sync(log,{sharedFiles})).files.published,{count:2,bytes:third.length});
    assert.equal(restarted.receipt(mutation).state,'confirmed');
    await b.sync(log,{sharedFiles});
    assert.equal(idOf(b,'art/map.png'),photo);
    assert.deepEqual(read(right,'art/map.png'),png);
    assert.equal(statSync(join(right,'art/map.png')).mode&0o777,0o640);
    assert.deepEqual(read(right,'clip.txt'),third);
    assert.equal(read(right,'empty.dat').length,0);
    assert.equal(read(right,'Trip.md').toString(),'See ![[map.png]]\n');
    assert.equal(exists(right,'photo.png')||exists(right,'data/raw.bin'),false);
    save(right,'art/map.png',next);
    assert.equal(b.capture().state,'pending');
    await flush(log,sharedFiles,b,restarted);
    assert.deepEqual(read(left,'art/map.png'),next);
    assert.equal(idOf(restarted,'art/map.png'),photo);
    assert.equal(restarted.capture(),undefined);
    assert.equal(b.capture(),undefined);
  });
  test(label+' bytes must be shared before an append, and a missing copy can be retried',async t=>{
    const {a,b,left,right,log,sharedFiles}=pair(t,one,two);
    await a.publishInitial(sharedFiles);
    await b.sync(log,{sharedFiles});
    save(left,'late.jpg',third);
    await assert.rejects(a.sync(log),{code:'file_store_required'});
    assert.equal(log.head.seq,0);
    const lossy={has:()=>false,get:()=>undefined,put:()=>{}};
    await assert.rejects(a.sync(log,{sharedFiles:lossy}),{code:'file_missing'});
    assert.equal(log.head.seq,0);
    assert.equal(a.pending,1);
    await a.sync(log,{sharedFiles});
    assert.equal(log.head.seq,1);
    save(left,'Trip.md','after\n');
    await a.sync(log,{sharedFiles});
    // The metadata arrives first. The old notes stay until the bytes do.
    await assert.rejects(b.sync(log,{sharedFiles:lossy}),{code:'file_missing'});
    assert.equal(b.head.seq,2);
    assert.equal(read(right,'Trip.md').toString(),note);
    assert.deepEqual(b.view().missing,['late.jpg']);
    assert.deepEqual(b.view().dirty,[]);
    save(right,'Local.md','written while waiting\n');
    assert.equal(b.capture().state,'pending');
    assert.equal(read(right,'Trip.md').toString(),note);
    const wrong={has:()=>true,get:()=>new Uint8Array(third.length),put:()=>{}};
    await assert.rejects(b.sync(log,{sharedFiles:wrong}),{code:'file_mismatch'});
    assert.equal(exists(right,'late.jpg'),false);
    await b.sync(log,{sharedFiles});
    assert.deepEqual(read(right,'late.jpg'),third);
    assert.equal(read(right,'Trip.md').toString(),'after\n');
    assert.equal(read(right,'Local.md').toString(),'written while waiting\n');
  });
  test(label+' concurrent replacements keep the losing bytes for review and rescue',async t=>{
    const {a,b,left,right,log,sharedFiles,keep}=pair(t,one,two);
    await a.publishInitial(sharedFiles);
    await b.sync(log,{sharedFiles});
    save(left,'photo.png',next);save(right,'photo.png',third);
    await a.sync(log,{sharedFiles});
    const report=await b.sync(log,{sharedFiles});
    assert.equal(report.held.length,1);
    assert.deepEqual(report.written,[]);
    assert.deepEqual(read(right,'photo.png'),third);
    b.close();
    const again=keep(ReplicaFolder.open(one,right));
    const [held]=again.view().held;
    save(right,'photo.png',Buffer.from('newer'));
    assert.throws(()=>again.acceptRemote([held.mutation]),{code:'dirty_checkout'});
    assert.equal(read(right,'photo.png').toString(),'newer');
    save(right,'photo.png',third);
    assert.deepEqual(again.acceptRemote([held.mutation]),['photo.png']);
    assert.deepEqual(read(right,'photo.png'),next);
    const lost=again.view().rejections[held.mutation].request.mutation.ops[0].content;
    assert.deepEqual(Buffer.from(again.attachment(lost.revision)),third);
    assert.equal(again.submit('rescue',put('saved','mine.png',third)).state,'pending');
    assert.deepEqual(read(right,'mine.png'),third);
    await flush(log,sharedFiles,again,a);
    assert.deepEqual(read(left,'mine.png'),third);
    assert.throws(()=>again.submit('unknown',put('other','x.png',Buffer.from('never stored'))),{code:'file_missing'});
    assert.equal(again.receipt('unknown'),undefined);
  });
  test(label+' an API move rewrites links and files together, and a racing edit undoes both',async t=>{
    const {left,keep}=space(t);
    save(left,'Trip.md','See ![map](photo.png)\n');save(left,'photo.png',png);save(left,'two.bin',next);
    ReplicaFolder.create(one,left,{device,collection,attachments:true}).close();
    // Each complete observation classifies its paths exactly once. Submit
    // takes two before staging, one before installation and one after it.
    let hook,scans=0;
    const engine=Object.assign(op=>{
      if(hook&&op.op==='replica_assets'&&op.action==='paths')hook(++scans);
      return two(op);
    },{batch:two.batch,replay:two.replay});
    const racing=(id,from,to,at,action,problem)=>{
      const peer=keep(ReplicaFolder.open(engine,left));
      const before=read(left,'Trip.md').toString();
      const op={op:'file_move',id:idOf(peer,from),from,to,if_revision:token(peer,from),update_refs:true};
      let staged;
      scans=0;
      hook=count=>{
        if(count!==at)return;
        staged=exists(left,to);
        action();
      };
      assert.throws(()=>peer.submit(id,op),problem);
      hook=undefined;
      assert.equal(staged,at===4);
      assert.equal(read(left,'Trip.md').toString(),before);
      assert.deepEqual(read(left,from),png);
      assert.equal(exists(left,to),false);
      assert.equal(exists(left,'.mdbase-blood-txn'),false);
      assert.equal(peer.receipt(id).state,'pending');
      assert.equal(marker(left).payload.writing,undefined);
      return peer;
    };
    const first=racing('one','photo.png','art/new.png',3,()=>save(left,'two.bin',third),{code:'concurrent_modification'});
    assert.deepEqual(first.view().dirty,['two.bin']);
    assert.equal(first.capture().state,'pending');
    assert.deepEqual(read(left,'art/new.png'),png);
    assert.deepEqual(read(left,'two.bin'),third);
    assert.equal(read(left,'Trip.md').toString(),'See ![map](art/new.png)\n');
    first.close();
    const second=racing('two','art/new.png','last.png',4,()=>save(left,'two.bin',next),{code:'unexpected_files'});
    assert.deepEqual(second.view().dirty,['two.bin']);
    second.capture();
    assert.deepEqual(read(left,'last.png'),png);
    assert.deepEqual(read(left,'two.bin'),next);
    assert.deepEqual(second.view().dirty,[]);
  });
  test(label+' bytes changed during a sync are never overwritten',async t=>{
    const {a,b,left,right,log,sharedFiles}=pair(t,one,two);
    const fresh=Buffer.from('fresh pixels');
    await a.publishInitial(sharedFiles);
    await b.sync(log,{sharedFiles});
    save(left,'photo.png',fresh);
    await a.sync(log,{sharedFiles});
    const racing={has:key=>sharedFiles.has(key),put:(...args)=>sharedFiles.put(...args),
      get:key=>{save(right,'data/raw.bin',third);return sharedFiles.get(key);}};
    await assert.rejects(b.sync(log,{sharedFiles:racing}),{code:'dirty_checkout'});
    assert.deepEqual(read(right,'data/raw.bin'),third);
    assert.deepEqual(read(right,'photo.png'),png);
    await flush(log,sharedFiles,b,a);
    assert.deepEqual(read(right,'photo.png'),fresh);
    assert.deepEqual(read(left,'data/raw.bin'),third);
  });
  test(label+' links, special names and nested collections are never tracked or deleted',async t=>{
    const {a,left,root,keep}=pair(t,one,two);
    save(left,'.secret.png','x');save(left,'node_modules/lib.bin','x');
    save(root,'outside.png','outside');
    symlinkSync(join(root,'outside.png'),join(left,'alias.png'));
    assert.equal(a.capture(),undefined);
    unlinkSync(join(left,'photo.png'));
    symlinkSync(join(root,'outside.png'),join(left,'photo.png'));
    assert.throws(()=>a.capture(),{code:'invalid_path'});
    unlinkSync(join(left,'photo.png'));
    save(left,'photo.png',png);
    linkSync(join(root,'outside.png'),join(left,'hard.png'));
    assert.throws(()=>a.capture(),{code:'invalid_path'});
    unlinkSync(join(left,'hard.png'));
    save(left,'sub/mdbase.yaml','');save(left,'sub/pic.png','x');
    assert.throws(()=>a.capture(),{code:'nested_collection'});
    rmSync(join(left,'sub'),{recursive:true});
    assert.equal(a.capture(),undefined);
    assert.equal(a.pending,0);
    a.close();
    keep(ReplicaFolder.open(two,left));
  });
}

test('an unseen rewrite with a restored timestamp and size is still captured',t=>{
  const {left,keep}=space(t);
  save(left,'a.bin','aaaa');
  const old=new Date(1e12);
  utimesSync(join(left,'a.bin'),old,old);
  const peer=keep(ReplicaFolder.create(wasm,left,{device,collection,attachments:true}));
  save(left,'a.bin','bbbb');
  utimesSync(join(left,'a.bin'),old,old);
  assert.deepEqual(peer.view().dirty,['a.bin']);
  assert.equal(peer.capture().state,'pending');
  assert.equal(Buffer.from(peer.attachment(revision('bbbb'))).toString(),'bbbb');
});

test('the option is explicit, validated and fixed at creation',async t=>{
  const {left,right,keep,root,sharedFiles}=space(t);
  save(left,'a.md','hi\n');save(left,'a.png',png);
  assert.throws(()=>ReplicaFolder.create(wasm,left,{device,collection,attachments:1}),{code:'invalid_request'});
  const plain=keep(ReplicaFolder.create(wasm,left,{device,collection}));
  const {payload}=marker(left);
  assert.equal(payload.format,'mdbase-blood/checkout/1');
  assert.deepEqual(Object.keys(payload.disk).sort(),['file_ids','files','ids']);
  assert.equal(exists(left,'.mdbase/blood-replica/files.sqlite'),false);
  assert.equal(plain.view().missing,undefined);
  const log=keep(new StoredReplicaLog(wasm,join(root,'log.sqlite'),{collection,initial:plain.initial}));
  await assert.rejects(plain.sync(log,{sharedFiles}),{code:'invalid_request'});
  await assert.rejects(plain.publishInitial(sharedFiles),{code:'invalid_request'});
  assert.throws(()=>plain.submit('x',put('x','x.png',png)),{code:'unsupported_folder_op'});
  save(right,'loose.png',png);
  assert.throws(()=>ReplicaFolder.create(wasm,right,{device,collection,attachments:true,initial:{files:{}}}),{code:'nonempty_checkout'});
  assert.deepEqual(read(right,'loose.png'),png);
  unlinkSync(join(right,'loose.png'));
  const peer=keep(ReplicaFolder.create(wasm,right,{device,collection,attachments:true,initial:{files:{}}}));
  assert.deepEqual(peer.view().missing,[]);
});

test('an unrepresentable attachment page does not advance the folder',async t=>{
  const {left,keep,sharedFiles}=space(t);
  save(left,'a.md','hi\n');
  const peer=keep(ReplicaFolder.create(native,left,{device,collection,attachments:true}));
  const options={collection,initial:peer.initial};
  const writer=new Replica(wasm,{...options,device:'other'}),log=new ReplicaLog(wasm,options);
  assert.equal(writer.submit('one',{op:'sync_settings',settings:{include:['image'],exclude:['scratch']}}).state,'pending');
  await writer.sync(log);
  const before=peer.serialize();
  await assert.rejects(peer.sync(log,{sharedFiles}),{code:'unsupported_folder_seed'});
  assert.equal(peer.serialize(),before);
  assert.equal(read(left,'a.md').toString(),'hi\n');
});

// End the process after each durable step. One journal has to finish or undo
// the notes and the binaries together, whichever engine reopens the folder.
const script=fileURLToPath(new URL('./journal-child.mjs',import.meta.url));
const start={'A.md':'start\n','B.md':'to [[A]]\n','one.png':png,'two.bin':next};
const cuts={
  'init-files':['starting','checkpoint'],
  capture:['capturing','submitted','checkpoint'],
  files:['submitted','projecting','published','backup-0','backup-1','install-2','install-3','backup-4','committed','release-new','retired','checkpoint'],
  recover:['recovery-claimed','restore-0'],
};
const kill=(root,cut,action,backend)=>{
  const child=spawnSync(process.execPath,['--no-warnings',script,root,cut,'replica',backend,action],{encoding:'utf8',timeout:60000});
  assert.equal(child.signal,'SIGKILL',[backend,action,cut,child.stderr].join(' '));
};
const tree=root=>Object.fromEntries(readdirSync(root,{recursive:true,withFileTypes:true})
  .filter(entry=>entry.isFile()).map(entry=>join(entry.parentPath,entry.name).slice(root.length+1))
  // A stop outside the published journal can leave an inert private directory.
  .filter(path=>!path.startsWith('.mdbase/')&&!/^\.mdbase-blood-(preparing|retired)-/.test(path)).sort().map(path=>[path,read(root,path).toString('hex')]));
const hex=files=>Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:1).map(([k,v])=>[k,Buffer.from(v).toString('hex')]));
const pairs=[['native','wasm'],['wasm','native']];
if(process.env.MDBASE_TEST_CHECKOUT)pairs.push(['native','standalone'],['wasm','standalone']);
for(const [writer,reader] of pairs){
  for(const [action,points] of Object.entries(cuts))test(writer+' interrupted '+action+' recovers notes and files on '+reader,async t=>{
    for(const point of points){
      const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','folder-files-cut-'));
      let peer,shared;
      try{
        for(const [path,data] of Object.entries(start))save(root,path,data);
        if(action!=='init-files')ReplicaFolder.create(engines[reader]??engines[writer],root,{device,collection,attachments:true}).close();
        if(action==='capture'){
          renameSync(join(root,'one.png'),join(root,'moved.png'));
          save(root,'two.bin',third);save(root,'B.md','outside\n');
        }
        if(action==='recover')kill(root,'install-2','files',writer);
        kill(root,point,action,writer);
        if(reader==='standalone')standalone(root,'recover');
        peer=ReplicaFolder.open(engines[reader]??engines[writer],root);
        const expected=action==='init-files'?start:action==='capture'
          ?{'A.md':'start\n','B.md':'outside\n','moved.png':png,'two.bin':third}
          :{'B.md':'to [[C]]\n','C.md':'start\n','art/moved.png':png};
        assert.deepEqual(tree(root),hex(expected),point);
        assert.deepEqual(peer.view().dirty,[]);
        assert.deepEqual(peer.view().missing,[]);
        assert.equal(peer.pending,action==='init-files'?0:1);
        assert.equal(exists(root,'.mdbase-blood-txn'),false);
        const log=new ReplicaLog(engines[writer],{collection,initial:peer.initial});
        shared=new SQLiteFileStore(':memory:');
        await peer.sync(log,{sharedFiles:shared});
        assert.equal(peer.pending,0);
        if(action==='capture')assert.deepEqual(Buffer.from(shared.get(revision(third))),third);
        peer.close();
        peer=ReplicaFolder.open(engines[writer],root);
        assert.equal(peer.capture(),undefined);
        assert.deepEqual(tree(root),hex(expected),point);
      }finally{
        shared?.close();
        peer?.close();
        rmSync(root,{recursive:true,force:true});
      }
    }
    t.diagnostic(points.length+' interruptions checked during '+action);
  });
}
test('an ambiguous binary after an interrupted projection is preserved',t=>{
  const {left,keep}=space(t);
  for(const [path,data] of Object.entries(start))save(left,path,data);
  ReplicaFolder.create(wasm,left,{device,collection,attachments:true}).close();
  kill(left,'projecting','files','wasm');
  save(left,'two.bin','later outside edit');
  assert.throws(()=>ReplicaFolder.open(native,left),{code:'ambiguous_checkout'});
  assert.equal(read(left,'two.bin').toString(),'later outside edit');
  assert.deepEqual(read(left,'one.png'),png);
  save(left,'two.bin',next);
  keep(ReplicaFolder.open(native,left));
  assert.deepEqual(read(left,'art/moved.png'),png);
  assert.equal(exists(left,'two.bin'),false);
});
