import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,symlinkSync,unlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {nativeEngine,wasmEngine,parse} from 'mdbase-blood/node';
import {ReplicaLog,Replica} from 'mdbase-blood/replica';
import {SQLiteFileStore} from '../lib/stored-files.mjs';
import {MemoryFileStore} from 'mdbase-blood/sdk';
import {openBackup,packBackup,zipBackup} from 'mdbase-blood/backup';

const binary=process.env.MDBASE_CLI??(process.env.MDBASE_DEV?'build/dev':'build/mdbase');
const native=nativeEngine(binary);
const module=await WebAssembly.compile(readFileSync(process.env.MDBASE_DEV?'build/dev.wasm':'build/mdbase.wasm'));
const wasm=await wasmEngine(module);
const hash=data=>createHash('sha256').update(data).digest();
const key=data=>'sha256:'+hash(data).toString('hex');
const meta=data=>({kind:'blob',revision:key(data),size:data.length,blob_id:hash(data).toString('hex'),id_epoch:0,part_size:1048576});
const bin=new Uint8Array([0,1,2,255,130]);
const large=Uint8Array.from({length:1024*1024+5},(_,i)=>i%249);
const empty=new Uint8Array();
const put=(id,path,source)=>({op:'file_put',id,path,content:meta(source)});

async function setup(engine,files){
  const collection='outdoors';
  const initial={files:{'Note.md':'---\ntag: ok\n---\n![map](map.png)\n'},
    objects:{paper:{path:'map.png',kind:'ordinary',content:meta(bin)}}};
  const peer=new Replica(engine,{collection,device:'desk',initial});
  const log=new ReplicaLog(engine,{collection,initial});
  for(const bytes of [large,empty,bin])files.put(key(bytes),bytes);
  for(const [i,op] of [
    put('paper','map.png',large),put('duplicate','second.bin',large),
    put('zero','empty.bin',empty),{op:'file_delete',id:'paper'},
    {op:'update',id:'Note.md',patch:{camera:{content:meta(new Uint8Array([99]))}}}
  ].entries()){
    const receipt=peer.submit('edit-'+i,op);
    assert.equal(receipt.state,'pending');
    await peer.sync(log);
  }
  return {log,peer,files};
}

for(const [name,engine,other] of [['Wasm',wasm,native],['native',native,wasm]]){
  test(name+' backup replays on both targets with historical, duplicate and zero-byte files',async t=>{
    const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','backup-'));
    const files=new SQLiteFileStore(join(root,'objects.sqlite'));
    t.after(()=>{files.close();rmSync(root,{recursive:true,force:true});});
    const {log,peer}=await setup(engine,files);
    assert.equal(log.head.seq,5);
    const packed=await packBackup(engine,log,files);
    const reading=openBackup(other,packed.slice());
    const restored=await reading;
    assert.equal(restored.archive,log.serialize());
    assert.equal(restored.collection,log.collection);
    assert.deepEqual(restored.head,log.head);
    assert.deepEqual(restored.attachments.map(o=>o.revision),[bin,large,empty].map(key).sort());
    assert.equal(restored.bytes,bin.length+large.length);
    const destination=new MemoryFileStore();
    await restored.restoreFiles(destination);
    for(const data of [bin,large,empty])assert.deepEqual(destination.get(key(data)),data);
    restored.get(key(bin)).fill(0);
    assert.deepEqual(restored.get(key(bin)),bin);
    const fresh=ReplicaLog.restore(other,restored.archive);
    assert.deepEqual(await packBackup(other,fresh,restored),packed);
    const {collection,initial}=parse(restored.archive);
    const reader=new Replica(other,{collection,initial,device:'new'});
    await reader.sync(fresh);
    assert.deepEqual(reader.view().confirmed,peer.view().confirmed);
    await assert.rejects(()=>packBackup(engine,peer,files),{code:'wrong_endpoint'});
    await assert.rejects(()=>packBackup(engine,log,new Map()),{code:'missing_attachment'});
    await assert.rejects(()=>packBackup(engine,log,{get:revision=>new Uint8Array(files.get(revision).length)}),
      {code:'content_mismatch'});
  });

  test(name+' backup checks the inner bytes, length, replay and outer checksum before writing',async()=>{
    const {log,files}=await setup(engine,new MemoryFileStore());
    const packed=await packBackup(engine,log,files);
    const resign=bytes=>bytes.set(hash(bytes.subarray(0,-32)),bytes.length-32);
    const decoding=openBackup(other,packed);
    packed.fill(0);
    assert.equal((await decoding).archive,log.serialize());
    const original=await packBackup(engine,log,files);
    for(const index of [0,22,54,original.length-37,original.length-1]){
      const changed=original.slice();changed[index]^=13;
      await assert.rejects(()=>openBackup(other,changed));
    }
    const corrupt=original.slice();
    corrupt[corrupt.length-33]^=1;
    resign(corrupt);
    await assert.rejects(()=>openBackup(other,corrupt),{code:'content_mismatch'});
    const badLog=original.slice();
    const i=Buffer.from(badLog).indexOf('outdoors');
    assert.ok(i>=0);
    badLog[i]=98;resign(badLog);
    await assert.rejects(()=>openBackup(other,badLog),{code:'invalid_archive'});
    const extra=new Uint8Array(original.length+1);
    extra.set(original);resign(extra);
    await assert.rejects(()=>openBackup(other,extra),{code:'invalid_backup'});
    await assert.rejects(()=>openBackup(other,original.slice(0,-1)));
    const short=original.slice(0,-1);
    resign(short);
    await assert.rejects(()=>openBackup(other,short),{code:'invalid_backup'});
  });
}

test('no attachment store is needed for text and the packed log preserves wide integers',async()=>{
  const log=new ReplicaLog(wasm,{collection:'day',initial:{files:{'大.md':'\ufeff---\nbig: 9007199254740997\n---\r\n🌻\r\n'},
    mtimes:{'大.md':9007199254740997n}}});
  const copy=await openBackup(native,await packBackup(wasm,log));
  assert.equal(copy.bytes,0);
  assert.equal(copy.archive,log.serialize());
  assert.equal(parse(copy.archive).initial.mtimes['大.md'],9007199254740997n);
});

function cli(args,input,expected=true){
  const result=spawnSync(binary,['backup',...args],{input,maxBuffer:64*1024*1024});
  if(result.error)throw result.error;
  assert.equal(result.signal,null);
  if(expected)assert.equal(result.status,0,result.stderr.toString());
  else{
    assert.notEqual(result.status,0);
    assert.equal(result.stdout.length,0);
    assert.ok(result.stderr.length>0);
  }
  return result.stdout;
}

test('the compiled Blood CLI opens, edits and repacks an SDK backup with no host adapter',async t=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','backup-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {files,log}=await setup(wasm,new MemoryFileStore());
  const logpath=join(root,'history.json');
  const text=log.serialize();
  writeFileSync(logpath,text);
  const original=await packBackup(wasm,text,files);
  const path=join(root,'original.blood');
  writeFileSync(path,original);
  const inspected=JSON.parse(cli(['inspect',path]));
  assert.deepEqual(inspected.head,log.head);
  assert.equal(inspected.paths['Note.md'].id,'Note.md');
  assert.ok(inspected.paths['Note.md'].revision.startsWith('sha256:'));
  assert.equal(inspected.paths['second.bin'].revision,key(large));
  assert.equal(inspected.paths['map.png'],undefined);
  assert.equal(cli(['log','-'],original).toString(),text);
  for(const data of [empty,bin,large]){
    assert.deepEqual(new Uint8Array(cli(['object',path,key(data)])),data);
    writeFileSync(join(root,key(data).slice(7)),data);
  }
  cli(['object',path,key(new Uint8Array([5]))],undefined,false);
  assert.deepEqual(new Uint8Array(cli(['pack',logpath,root])),original);
  const orphan=join(root,key(bin).slice(7));
  unlinkSync(orphan);
  cli(['pack',logpath,root],undefined,false);
  symlinkSync(logpath,orphan);
  cli(['pack',logpath,root],undefined,false);
  unlinkSync(orphan);
  writeFileSync(orphan,bin.slice().reverse());
  cli(['pack',logpath,root],undefined,false);

  const patch=JSON.stringify({op:'update',id:'Note.md',patch:{title:'Coast'},if_revision:inspected.paths['Note.md'].revision});
  const revised=cli(['edit',path,'on-shore','-'],patch);
  const checked=await openBackup(wasm,revised);
  assert.equal(checked.head.seq,log.head.seq+1);
  const replay=ReplicaLog.restore(wasm,checked.archive);
  assert.match(replay.view().confirmed.files['Note.md'],/title: Coast/);
  const nextpath=join(root,'edited.blood');
  writeFileSync(nextpath,revised);
  assert.deepEqual(cli(['advance',path,'-'],checked.archive),revised);
  cli(['edit',nextpath,'on-shore','-'],patch,false);
  cli(['edit',nextpath,'stale','-'],patch,false);
  cli(['advance',nextpath,logpath],undefined,false);
  assert.deepEqual(readFileSync(path),Buffer.from(original));
  const broken=revised.slice();
  broken[broken.length-34]^=1;
  for(const action of ['inspect','log','zip'])cli([action,'-'],broken,false);
  hash(broken.subarray(0,-32)).copy(broken,broken.length-32);
  cli(['zip','-'],broken,false);
});

test('ZIP export contains exact visible paths and raw bytes including Unicode, BOM and CRLF',async()=>{
  const files=new MemoryFileStore();
  files.put(key(bin),bin);files.put(key(empty),empty);
  const initial={files:{'Docs/旅.md':'\ufeffHello 🌿\r\n','mdbase.yaml':'spec_version: "0.3.0"\n'},
    objects:{a:{path:'Art/é.bin',kind:'ordinary',content:meta(bin)},b:{path:'empty.txt',kind:'ordinary',content:meta(empty)}}};
  const log=new ReplicaLog(wasm,{collection:'travel',initial});
  const packed=await packBackup(wasm,log,files);
  const zip=cli(['zip','-'],packed);
  assert.deepEqual(Buffer.from(await zipBackup(module,packed)),zip);
  assert.deepEqual(cli(['zip','-'],packed),zip);
  const check=spawnSync('python3',['-c',[
    'from io import BytesIO',
    'import json, sys, zipfile',
    'with zipfile.ZipFile(BytesIO(sys.stdin.buffer.read())) as z:',
    '    assert z.testzip() is None',
    '    assert len(z.infolist()) == 4',
    '    print(json.dumps({p:z.read(p).hex() for p in z.namelist()}))',
  ].join('\n')],{input:zip});
  assert.equal(check.status,0,check.stderr.toString());
  const contents={...initial.files,'Art/é.bin':bin,'empty.txt':empty};
  assert.deepEqual(JSON.parse(check.stdout),Object.fromEntries(
    Object.entries(contents).map(([path,data])=>[path,Buffer.from(data).toString('hex')])));
});

test('native folder import includes exact attachment bytes, tracks mtimes and respects nested collection boundaries',async t=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','backup-source-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const dir of ['Docs','Art','Child','.secret','node_modules'])mkdirSync(join(root,dir));
  for(const path of ['Child/mdbase.yaml','Child/hidden.md','.secret/note.md','node_modules/a.txt'])writeFileSync(join(root,path),'hidden');
  const content={'mdbase.yaml':'spec_version: "0.3.0"\n','Docs/Über.md':'\ufeffHello 🌿\r\n',
    'Art/map.bin':bin,'Art/empty.dat':empty,'Art/copy.bin':bin,'Docs/large.md':large};
  for(const [path,data] of Object.entries(content))writeFileSync(join(root,path),data);
  const load=(expected=true)=>cli(['from-folder','survey',root],null,expected);
  const packed=load();
  assert.deepEqual(load(),packed);
  const backup=await openBackup(wasm,packed);
  const {initial}=parse(backup.archive);
  assert.deepEqual(initial.files,{'Docs/Über.md':content['Docs/Über.md'],'mdbase.yaml':content['mdbase.yaml']});
  assert.equal(typeof initial.mtimes['Docs/Über.md'],'number');
  assert.equal(initial.objects['Docs/large.md'].kind,'unindexed_markdown');
  assert.equal(backup.bytes,bin.length+large.length);
  assert.equal(backup.attachments.length,3);
  assert.deepEqual(backup.get(key(bin)),bin);
  const info=JSON.parse(cli(['inspect','-'],packed));
  assert.deepEqual(Object.keys(info.paths).sort(),Object.keys(content).sort());
  const check=spawnSync('python3',['-c',[
    'from io import BytesIO',
    'import hashlib, json, sys, zipfile',
    'with zipfile.ZipFile(BytesIO(sys.stdin.buffer.read())) as z:',
    '    assert z.testzip() is None',
    '    print(json.dumps({p:hashlib.sha256(z.read(p)).hexdigest() for p in z.namelist()}))',
  ].join('\n')],{input:cli(['zip','-'],packed)});
  assert.equal(check.status,0,check.stderr.toString());
  assert.deepEqual(JSON.parse(check.stdout),Object.fromEntries(Object.entries(content).map(([p,data])=>[p,hash(data).toString('hex')])));
  for(const [path,value] of [['Docs/über.md','other'],['Docs/invalid.md',bin],['.mdbase-blood-txn','busy'],['Art/COM1.a','bad']]){
    writeFileSync(join(root,path),value);load(false);unlinkSync(join(root,path));
  }
  symlinkSync('Child',join(root,'link'));load(false);
});


test('the Wasm ZIP interface expands repeated live names, leaves short buffers intact and rejects damaged inputs',async()=>{
  const files=new MemoryFileStore();
  files.put(key(large),large);
  const objects=Object.fromEntries(['z','a','b'].map(id=>[id,{path:id+'.bin',kind:'ordinary',content:meta(large)}]));
  const log=new ReplicaLog(native,{collection:'images',initial:{files:{},objects}});
  const packed=await packBackup(native,log,files);
  const zip=cli(['zip','-'],packed);
  assert.ok(zip.length>packed.length*2);
  assert.deepEqual(Buffer.from(await zipBackup(module,packed)),zip);
  const {exports:e}=await WebAssembly.instantiate(module,{});
  e.__wasm_call_ctors?.();
  const src=e.blood_alloc(packed.length,16),dest=e.blood_alloc(17,16);
  assert.ok(src&&dest);
  try{
    new Uint8Array(e.memory.buffer,src,packed.length).set(packed);
    new Uint8Array(e.memory.buffer,dest,17).fill(99);
    assert.equal(Number(e.mdbase_backup_zip(src,packed.length,dest,17)),zip.length);
    assert.ok(new Uint8Array(e.memory.buffer,dest,17).every(b=>b===99));
    new Uint8Array(e.memory.buffer,src,packed.length)[16]^=1;
    assert.equal(Number(e.mdbase_backup_zip(src,packed.length,dest,17)),0);
    assert.ok(new Uint8Array(e.memory.buffer,dest,17).every(b=>b===99));
  }finally{e.blood_free(dest,17);e.blood_free(src,packed.length);}
  packed[packed.length-1]^=1;
  await assert.rejects(()=>zipBackup(module,packed),{code:'invalid_backup_export'});
});
