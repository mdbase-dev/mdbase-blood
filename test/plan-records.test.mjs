import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {RecordHistory,parse,stringify,nativeEngine,wasmEngine} from '../lib/node.mjs';

const example=parse(readFileSync('examples/planner.json','utf8'));
const dev=process.env.MDBASE_DEV;
const binary=dev?'build/dev':'build/mdbase';
const native=nativeEngine(binary);
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
const api={source:'api',stage:'submit',details:true,clock_ms:1767225600000};
const hash=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
for (const [label,engine,peer] of [['WASM',wasm,native],['native',native,wasm]]){
  test(label+' plans typed app edits, a move with links and a stale field assignment',()=>{
    const history=new RecordHistory(engine,example.state);
    for (const [i,m] of example.mutations.entries()){
      const {ops,...options}=m;
      const before=history.serialize();
      const preview=history.preview(ops,{...options,ifVersion:i});
      assert.equal(history.serialize(),before);
      assert.deepEqual(history.append(ops,{...options,ifVersion:i}),preview);
      if (i===1) {
        assert.ok(history.current('walk').document.endsWith('🦆 Check birds.\n'));
        assert.match(history.current('walk').document,/tags: \[day, creek\]/);
      }
      if (i===2){
        assert.equal(preview.details.link_rewrites[0].new_value,'[[Trips/Creek|Sunday plan]]');
        assert.equal(history.lookup('trips/walk.md').path,'Trips/Creek.md');
        assert.match(history.current('agenda').document,/Trips\/Creek/);
      }
      if(i===3){
        assert.deepEqual(preview.conflicts,[{kind:'field',field:'priority',base:{missing:true},id:'walk',kept:{value:1},lost:{value:4}}]);
        assert.match(history.current('walk').document,/status: done/);
        assert.match(history.current('walk').document,/modified: "2026-01-01T04:00:00.000Z"/);
      }
    }
    assert.equal(RecordHistory.replay(peer,history.serialize()).serialize(),history.serialize());
    assert.throws(()=>history.preview({op:'delete',id:'walk'},{ifVersion:3}),/version changed/);
    assert.equal(history.version,4);
  });
  test(label+' preview blocks a bad record and accepted history reports it',()=>{
    const history=new RecordHistory(engine,example.state);
    const {ops}=example.mutations[0];
    const invalid={...ops[0],frontmatter:{title:'Wrong',status:'invalid'}};
    const unchanged=history.serialize();
    assert.throws(()=>history.preview(invalid,{clock_ms:api.clock_ms}),e=>e.cause.error.code==='invalid_record');
    assert.throws(()=>history.append([{op:'delete',id:'agenda'},invalid],api),e=>e.cause.error.code==='invalid_record');
    assert.equal(history.serialize(),unchanged);
    const accepted=history.append(invalid,{...api,stage:'head'});
    assert.ok(accepted.details.issues.length>0);
    assert.equal(accepted.details.issues[0].id,'walk');
    assert.ok(history.current('walk'));
    assert.throws(()=>history.append({...invalid,id:'another',path:'Two.md'},{...api,validation:'off'}),
      e=>e.cause.error.details.reason==='duplicate_value');
  });
  test(label+' handles submission, rebase and recovery of concurrent body changes',()=>{
    const history=new RecordHistory(engine,{files:{'n.md':'1\n2\nB\n4\n'}});
    const id='n.md';
    const before='1\n2\n3\n4\n';
    const update={op:'update',id,body_base:hash(before),body_base_text:before,body:'1\n2\nX\n4\n'};
    assert.throws(()=>history.preview(update),e=>e.cause.error.details.reason==='body');
    assert.throws(()=>history.preview({...update,body_base_text:'invented',body:'alt'}),e=>e.cause.error.code==='invalid_request');
    const rescue=history.append({...update,patch:{title:'kept'}},{...api,stage:'resurrect'});
    assert.equal(rescue.status,'conflicted');
    assert.equal(rescue.conflicts[0].kept.text,'1\n2\nB\n4\n');
    assert.equal(rescue.conflicts[0].lost.text,'1\n2\nX\n4\n');
    const rebased=history.append({...update,body:undefined,body_edits:[{start:0,end:1,insert:'🍃'}]},api);
    assert.equal(rebased.status,'merged');
    assert.equal(history.current(id).document,'---\ntitle: kept\n---\n🍃\n2\nB\n4\n');
  });
  test(label+' uses one deterministic stream across creates and requires seed and clock when used',()=>{
    const name='_types/task.md';
    const source=example.state.files[name].replace('      created: {now: true}',
      '      created: {now: true}\n      uid: {uuid: true}\n      when: {today: true}');
    const history=new RecordHistory(engine,{files:{[name]:source,'mdbase.yaml':example.state.files['mdbase.yaml']}});
    const batch=['first','second'].map(id=>({op:'create',id,path:id+'.md',type:'task',frontmatter:{status:'open',title:id}}));
    const seed='ab'.repeat(32);
    assert.throws(()=>history.preview(batch,{seed}));
    assert.throws(()=>history.preview(batch,{clock_ms:api.clock_ms}));
    const plan=history.append(batch,{...api,seed,clock_ms:api.clock_ms+1,local_date:'2025-12-31',timezone:'America/Los_Angeles'});
    const [a,b]=plan.effects.map(e=>e.document);
    assert.notEqual(a.match(/uid: (.*)/)[1],b.match(/uid: (.*)/)[1]);
    assert.match(b,/2026-01-01T00:00:00.001Z/);
    assert.match(b,/2025-12-31/);
    assert.equal(RecordHistory.replay(peer,history.serialize()).serialize(),history.serialize());
  });
  test(label+' typed changes are linked by ID even across delete, path reuse and restore',()=>{
    const h=new RecordHistory(engine,{files:{'n.md':'live'},ids:{id:'n.md'}});
    h.append({op:'delete',id:'id',if_revision:hash('live')},api);
    h.append({op:'create',id:'new',path:'N.md',body:'second'},api);
    const update={op:'update',id:'id',body:'late edit'};
    assert.throws(()=>h.preview({...update,require_live:true}),e=>e.cause.error.details.reason==='deleted');
    const restored=h.append(update,api);
    assert.equal(restored.status,'merged');
    assert.equal(h.current('id').path,'n (2).md');
    assert.equal(h.lookup('n.md').id,'new');
    assert.equal(h.current('new').document,'second');
    assert.equal(h.deleted('id'),undefined);
    assert.deepEqual(RecordHistory.replay(peer,h.archive()).checkpoint(),h.checkpoint());
  });
}

test('the CLI archive of a typed batch replays in WASM',()=>{
  const result=spawnSync(binary,['history','-','--archive'],{input:stringify(example),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const h=RecordHistory.replay(wasm,result.stdout);
  assert.equal(h.version,4);
  assert.equal(h.current('walk').path,'Trips/Creek.md');
});

const types='_types/task.md',config='mdbase.yaml';
const put=(path,document,more={})=>({op:'resource_put',path,document,...more});
const install=put(types,example.state.files[types]);
const addition=example.mutations[0].ops[0];
for(const [label,engine,peer] of [['WASM',wasm,native],['native',native,wasm]]){
  test(label+' stages resources and observes operation order for record edits',()=>{
    const h=new RecordHistory(engine);
    assert.throws(()=>h.append([addition,install],api),e=>e.cause.error.details.reason==='unknown_type');
    assert.equal(h.version,0);
    const receipt=h.append([install,addition],api);
    assert.equal(receipt.details.ends_batch,true);
    assert.deepEqual(receipt.details.touches,['i:walk','p:trips/walk.md','r:'+types]);
    assert.deepEqual(receipt.effects.map(e=>e.kind),['put_resource','put_record']);
    assert.match(h.current('walk').document,/created: /);
    const noop=h.preview(install,api);
    assert.equal(noop.details.ends_batch,true);
    assert.deepEqual(noop.effects,[]);
    const before=h.serialize();
    assert.throws(()=>h.append([{op:'delete',id:'walk'},put(types,'broken')],api),
      e=>e.cause.error.code==='invalid_record');
    assert.equal(h.serialize(),before);
    assert.deepEqual(RecordHistory.replay(peer,h.serialize()).checkpoint(),h.checkpoint());
  });
  test(label+' preserves the role of a retired definition across a checkpoint',()=>{
    const h=new RecordHistory(engine,example.state);
    const old=example.state.files[config];
    const newFolder=put(config,old+'settings:\n  types_folder: definitions\n',{base_revision:hash(old)});
    const change=h.append(newFolder,api);
    assert.equal(change.details.ends_batch,true);
    assert.equal(h.checkpoint().pinned_roles,true);
    const j=new RecordHistory(peer,h.checkpoint());
    assert.deepEqual(j.checkpoint(),h.checkpoint());
    assert.equal(j.lookup(types),undefined);
    assert.throws(()=>j.preview(addition,api),e=>e.cause.error.details.reason==='unknown_type');
    j.append([put(config,old),addition],api);
    assert.equal(j.checkpoint().pinned_roles,undefined);
    assert.equal(j.current('walk').path,'Trips/Walk.md');
    assert.equal(j.checkpoint().files[types],install.document);
  });
  test(label+' repairs invalid configurations and replays a stale resource precondition',()=>{
    const h=new RecordHistory(engine, {files:{[config]:'not a mapping'}});
    assert.throws(()=>h.preview(addition,api),e=>e.cause.error.code==='collection_invalid');
    const repair=put(config,example.state.files[config],{must_not_exist:true});
    assert.throws(()=>h.preview(repair,api),e=>e.cause.error.details.reason==='path_taken');
    const receipt=h.append([repair,install,addition],{...api,stage:'resurrect'});
    assert.deepEqual(receipt.notes,[{id:null,code:'concurrent_modification'}]);
    assert.equal(receipt.status,'merged');
    assert.deepEqual(RecordHistory.replay(peer,h.serialize()).checkpoint(),h.checkpoint());
  });
  test(label+' logical paths cannot escape the collection or be used to bypass host path checks',()=>{
    const h=new RecordHistory(engine);
    for(const key of ['.mdbase/secret','a/../secret','a\\b','a//b','/abs','\0file','_types/'+'z'.repeat(1020)]){
      assert.throws(()=>h.preview(put(key,'a')),e=>['too_large','invalid_request'].includes(e.cause.error.code));
    }
    h.append(put('_types/aux.txt','logical only'),api);
    assert.equal(RecordHistory.replay(peer,h.serialize()).checkpoint().files['_types/aux.txt'],'logical only');
    const write=engine({op:'collection',files:{},operations:[{op:'create',path:'aux.md',body:'reject on host'}]});
    assert.equal(write.results[0].error.code,'invalid_path');
  });
}

for(const [name,engine,other] of [['native',native,wasm],['wasm',wasm,native]]){
  test(name+' verifies a retained body, fills the second edit and replays without a store',()=>{
    const base='red\nblue\ngreen\n';
    const token=hash(base);
    const state={files:{'note.md':'---\nkey: yes\n---\nred\nblue\nGREEN\n'}};
    const log=new RecordHistory(engine,{...state,retained_bodies:{[token]:base}});
    const ops=[{op:'create',id:'next',path:'next.md',body:'ok'},
      {op:'update',id:'note.md',body_base:token,body_edits:[{start:0,end:3,insert:'RED'}]}];
    const missing=new RecordHistory(engine,state);
    assert.throws(()=>missing.submit(ops,api),e=>e.cause.error.details.reason==='body_base_unavailable');
    const preview=log.preview(ops,api);
    assert.deepEqual(preview.details.base_text_fills,[{op_index:1,text:base}]);
    assert.deepEqual(log.submit(ops,api),preview);
    assert.equal(log.current('note.md').document,'---\nkey: yes\n---\nRED\nblue\nGREEN\n');
    const portable=structuredClone(ops);
    for(const {op_index,text} of preview.details.base_text_fills) portable[op_index].body_base_text=text;
    assert.deepEqual(missing.submit(portable,api).effects,preview.effects);
    assert.deepEqual(RecordHistory.replay(other,log.serialize()).checkpoint(),log.checkpoint());
    assert.equal(ops[1].body_base_text,undefined);
    assert.throws(()=>new RecordHistory(engine,{...state,retained_bodies:{[token]:'other'}}),
      e=>e.cause.error.details.reason==='retained_body_mismatch');
    const archive=log.archive();
    archive.initial.retained_bodies[token]+='!';
    assert.throws(()=>RecordHistory.replay(other,archive),e=>e.cause.error.details.reason==='retained_body_mismatch');
  });
}
