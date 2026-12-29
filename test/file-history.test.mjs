import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {RecordHistory,nativeEngine,wasmEngine,parse,stringify} from '../lib/node.mjs';

const dev=process.env.MDBASE_DEV;
const native=nativeEngine(dev?'build/dev':'build/mdbase');
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
const example=parse(readFileSync('examples/files.json','utf8'));
const [settings,put,move,remove,demote,promote]=example.mutations.map(m=>m.ops[0]);
const reject=(fn,code,reason)=>assert.throws(fn,e=>
  e.cause?.error?.code===code && (!reason || e.cause.error.details?.reason===reason));
const revision=s=>'sha256:'+createHash('sha256').update(s).digest('hex');

for (const [name,run,other] of [['native',native,wasm],['wasm',wasm,native]]) {
  test(name+' file move, stale deletion, record transition, archive and resumption',()=>{
    const log=new RecordHistory(run,example.state);
    const entries=log.extend(example.mutations.slice(0,5));
    assert.deepEqual(entries[2].effects.map(e=>e.kind),['put_attachment_file','put_record']);
    assert.equal(entries[1].effects[0].mtime,42);
    assert.equal(entries[2].effects[0].mtime,null);
    assert.deepEqual(entries[3].conflicts,[{kind:'delete',id:'map',field:null,base:null,
      kept:{file:put.content},lost:{deleted:true}}]);
    assert.equal(log.current('walk'),undefined);
    assert.equal(log.fileAt('TRAIL.MD').kind,'unindexed_markdown');
    assert.equal(log.fileAt('maps/fern.png'),undefined);
    const f=log.fileAt('Maps/Ridge.png');
    assert.equal(f.id,'map');
    f.content.key_epoch=2;
    entries[1].effects[0].content.key_epoch=999;
    assert.deepEqual(log.file('map').content,put.content);
    const resumed=RecordHistory.replay(other,log.serialize());
    resumed.append(promote,{ifVersion:5});
    assert.equal(resumed.lookup('Trail.md').document,promote.document);
    assert.equal(resumed.file('walk'),undefined);
    assert.equal(resumed.deletedFile('walk'),undefined);
    resumed.append({op:'file_delete',id:'map'});
    assert.equal(resumed.fileAt(move.to),undefined);
    assert.equal(resumed.deleted('map'),undefined);
    assert.deepEqual(resumed.deletedFile('map').content,put.content);
    const checkpoint=new RecordHistory(run,resumed.checkpoint());
    assert.equal(checkpoint.append(put,{clock_ms:42}).status,'merged');
    assert.equal(checkpoint.deletedFile('map'),undefined);
    assert.equal(checkpoint.file('map').path,put.path);
    const edited=resumed.archive();
    edited.entries[2].effects[0].content.key_epoch=3;
    assert.throws(()=>RecordHistory.replay(run,edited),/Receipt mismatch at mutation 2/);
  });

  test(name+' explicit path owners shadow stale aliases and never alias file moves',()=>{
    const log=new RecordHistory(run,example.state);
    log.append({id:'walk',base:log.current('walk'),new:{path:'Other.md',document:'moved'}});
    assert.equal(log.lookup('trail.md').path,'Other.md');
    log.append({op:'unindexed_markdown_put',id:'new',path:'TRAIL.MD',content:demote.content});
    assert.equal(log.lookup('trail.md'),undefined);
    assert.equal(log.fileAt('trail.md').id,'new');
    log.append({op:'file_move',id:'new',from:'TRAIL.MD',to:'Long.md'});
    assert.equal(log.lookup('trail.md').id,'walk');
    assert.equal(log.fileAt('trail.md'),undefined);
    assert.deepEqual(log.checkpoint().aliases,{'trail.md':'walk'});
    reject(()=>log.append({op:'file_move',id:'new',from:'Long.md',to:'Other.md'},{source:'api'}),'conflict','path_taken');
    reject(()=>log.append({id:'new',new:{path:'Short.md',document:'short'}}),'invalid_request','id_is_file');
    reject(()=>log.append({...put,id:'walk'},{clock_ms:42}),'invalid_request','id_is_record');
    assert.deepEqual(new RecordHistory(other,log.checkpoint()).checkpoint(),log.checkpoint());
  });

  test(name+' failed batches publish neither settings, earlier edits nor partially rewritten links',()=>{
    const log=new RecordHistory(run,example.state);
    log.extend(example.mutations.slice(0,2));
    const saved=log.serialize();
    reject(()=>log.extend([{ops:[move]},{ops:[{...remove,if_revision:remove.base}]}]),'conflict','revision');
    reject(()=>log.append([move,{op:'file_put',id:'f',path:'a.bin',content:demote.content}],{source:'api'}),'invalid_request','excluded');
    reject(()=>log.append(remove,{source:'api',conflict_mode:'reject'}),'conflict','field');
    reject(()=>log.append([move,{...move,id:'f'}]),'invalid_request','duplicate_batch_path');
    reject(()=>log.append({op:'file_move',id:'map',from:put.path,to:'../outside.jpg'}),'invalid_request','path_traversal');
    reject(()=>log.append(settings),'invalid_request','external_op');
    assert.equal(log.serialize(),saved);
    assert.equal(log.append({...put,mtime:null,content:{...put.content,key_epoch:4}}).effects.length,1);
    assert.equal(log.append({...put,mtime:null,content:{...put.content,key_epoch:4}}).effects.length,0);
  });

  test(name+' recovery reports conflicts and skips kind transitions with no mutation of the holder',()=>{
    const log=new RecordHistory(run,example.state);
    const opts={stage:'resurrect'};
    assert.deepEqual(log.append(demote,opts).notes,[{code:'unindexed_kind_transition_requires_capture',id:'walk'}]);
    const lost=log.append({op:'unindexed_markdown_put',path:'Trail.md',content:demote.content,id:'walk'},opts);
    assert.equal(lost.status,'conflicted');
    assert.equal(lost.conflicts[0].kept.text,example.state.files['Trail.md']);
    assert.deepEqual(lost.conflicts[0].lost,{unindexed_markdown:demote.content});
    const recovered=log.append({op:'unindexed_markdown_put',path:'Trail.md',content:demote.content,id:'other'},opts);
    assert.equal(recovered.effects[0].path,'Trail (2).md');
    assert.equal(recovered.notes[0].code,'record_renamed');
    assert.equal(log.fileAt('Trail (2).md').id,'other');
  });

  test(name+' descriptors carry exact byte lengths, times, and epochs',()=>{
    const log=new RecordHistory(run);
    for (const patch of [{size:-1},{size:1.5},{size:'5'},
      {collection:'x'},{attachment_id:'z'.repeat(64)},{revision:'SHA256:1234'},
      {manifest_hash:'a'.repeat(64)},{key_epoch:-3},{unknown:true}]) {
      reject(()=>log.append({...put,content:{...put.content,...patch}},{clock_ms:42}),'invalid_request');
    }
    assert.throws(()=>log.append({...put,content:{...put.content,size:18446744073709551616n}}),RangeError);
    assert.throws(()=>run({op:'write',path:'n.md',source:'',set:{size:9223372036854775808n}}),RangeError);
    reject(()=>log.append(put),'invalid_request');
    reject(()=>log.append(put,{clock_ms:43}),'invalid_request');
    reject(()=>log.append({op:'file_put',id:'map',path:put.path,content:put.content}),'invalid_request','content_kind');
    reject(()=>log.append({op:'file_put',id:'f',path:'f.bin',content:{...demote.content,part_size:0}}),'invalid_request');
    reject(()=>log.append({op:'sync_settings',settings:{include:['photo'],exclude:[]}},{source:'api'}),'invalid_request');
    assert.equal(log.version,0);
    const size=18446744073709551615n, clock=-9223372036854775808n;
    const content={...put.content,size,key_epoch:size-1n};
    log.append({...settings,settings:{include:['image'],exclude:[],max_size:size-1n}},{source:'api'});
    reject(()=>log.append({...put,content,mtime:clock},{source:'api',clock_ms:clock}),'invalid_request','excluded');
    const receipt=log.append({...put,content,mtime:clock},{clock_ms:clock});
    assert.equal(receipt.effects[0].mtime,clock);
    assert.deepEqual(RecordHistory.replay(other,log.serialize()).file('map').content,content);
  });
}

test('1 MiB is an inclusive byte limit for reindexing, independent of code point count',()=>{
  const document='🧭'.repeat(262144);
  const state={files:{},objects:{walk:{kind:'unindexed_markdown',path:demote.path,content:demote.content}}};
  for(const engine of [native,wasm]) {
    const log=new RecordHistory(engine,state);
    reject(()=>log.append({...promote,document:document+'x'}),'too_large','record_too_large');
    reject(()=>log.append({...promote,prior:{...demote.content,id_epoch:3}}),'conflict','revision');
    assert.equal(log.append({...promote,document}).effects[0].document,document);
    const edit={...demote,prior_revision:revision(document)};
    reject(()=>log.append({...edit,content:{...demote.content,size:1048576}}),'invalid_request','not_oversized');
    assert.equal(log.append(edit).effects[0].kind,'put_unindexed_markdown');
    assert.deepEqual(log.file('walk').content,demote.content);
  }
});

test('ordinary promotion checks exact plaintext and preserves frontmatter comments',()=>{
  const s='---\ntitle: Å # kept\n---\r\nText\r\n';
  const prior={...put.content,revision:revision(s),size:Buffer.byteLength(s)};
  const item={kind:'ordinary',path:'New.md',content:prior};
  const state={files:{},objects:{new:item}};
  const op={op:'ordinary_file_to_record',id:'new',path:item.path,document:s,prior};
  for(const engine of [native,wasm]) {
    const log=new RecordHistory(engine,state);
    reject(()=>log.append({...op,document:s.normalize('NFC')}),'invalid_request','promotion_source_mismatch');
    reject(()=>log.append({...op,prior:{...prior,key_epoch:9}}),'conflict','revision');
    assert.equal(log.append(op).effects[0].kind,'reindex_ordinary_file');
    assert.equal(log.current('new').document,s);
  }
});

test('standalone archive and receipt validation interoperate with WASM without Node at runtime',()=>{
  const command=(args,input)=>spawnSync(dev?'build/dev':'build/mdbase',['history',...args],{input,encoding:'utf8'});
  for(const file of ['examples/files.json','examples/history.json']) {
    const original=parse(readFileSync(file,'utf8'));
    const first=command([file,'--archive']);
    assert.equal(first.status,0,first.stderr);
    const saved=parse(first.stdout);
    const result=RecordHistory.replay(wasm,saved);
    assert.deepEqual(wasm({op:'history_log',input:original,archive:true}),saved);
    const final=command(['-'],result.serialize());
    assert.equal(final.status,0,final.stderr);
    assert.deepEqual(parse(final.stdout),{valid:true,verified:true,version:result.version,state:result.checkpoint(),entries:saved.entries});
    assert.equal(wasm({op:'history_log',input:original}).verified,false);
    saved.entries[0].status='tampered';
    const failed=command(['-'],stringify(saved));
    assert.equal(failed.status,1);
    const error=parse(failed.stdout);
    assert.equal(error.index,0);
    assert.equal(error.error.code,'receipt_mismatch');
    assert.equal('state' in error,false);
    assert.deepEqual(wasm({op:'history_log',input:saved}),error);
  }
  const log=new RecordHistory(wasm);
  log.append({...put,content:{...put.content,size:18446744073709551615n}},{clock_ms:42});
  const wide=command(['-'],log.serialize());
  assert.equal(wide.status,0,wide.stderr);
  assert.equal(parse(wide.stdout).state.objects.map.content.size,18446744073709551615n);
  for(const text of ['{"state":{},"mutations":[],"mutations":[]}', '{x:1}', 'not json']) {
    assert.equal(command(['-'],text).status,2);
  }
});

test('submit preflight reports the identity of a lost link and the planned rewrite',()=>{
  for(const engine of [native,wasm]) {
    const plan=op=>{
      const log=new RecordHistory(engine,example.state);
      log.extend(example.mutations.slice(0,2));
      return log.append(op,{source:'api',stage:'submit',details:true}).details;
    };
    const broken=plan({...move,update_refs:false});
    assert.deepEqual(broken.broken_links,[{op_index:0,id:'walk',target:'map',path:'Trail.md',field:null,value:'![map](maps/Fern.png)'}]);
    assert.deepEqual(broken.touches,['i:map','p:maps/fern.png','p:maps/ridge.png']);
    const fixed=plan(move);
    assert.deepEqual(fixed.link_rewrites,[{op_index:0,id:'walk',path:'Trail.md',field:null,
      old_value:'![map](maps/Fern.png)',new_value:'![map](maps/Ridge.png)'}]);
    assert.deepEqual(fixed.broken_links,[]);
    assert.ok(fixed.touches.includes('i:walk'));
  }
});
