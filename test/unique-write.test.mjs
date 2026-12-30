import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession,openHistory,wasmHistories,wasmSessions,wasmEngine,nativeEngine} from '../lib/node.mjs';
import {Replica,ReplicaLog} from 'mdbase-blood/replica';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(executable+'.wasm');
const native=nativeEngine(executable),wasm=await wasmEngine(bytes);
const engines={
  wasm:{start:await wasmSessions(bytes),history:await wasmHistories(bytes),engine:wasm},
  native:{start:files=>openNativeSession(files,{executable}),history:state=>openHistory(state,{backend:'native',executable}),engine:native},
};
const definition=(scope,selector='tags[]')=>'---\nkind: mdbase.type\nname: entry\nversion: 1\n'+
  'match: {where: {type: entry}}\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n'+
  'collection:\n  unique:\n    - '+JSON.stringify({scope,field:selector,enforce:'write',
    ...scope==='path_glob'?{path_glob:'Here/**'}:{}})+'\n---\n';
const note=(fields,typed=true)=>'---\n'+(typed?'type: entry\n':'')+
  Object.entries(fields).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n';
const config='spec_version: "0.3.0"\nsettings:\n  validation: off\n';
const files=(scope,rows,field)=>({'mdbase.yaml':config,'_types/entry.md':definition(scope,field),...rows});
const a='Here/A.md',b='Here/B.md',c='Here/C.md',d='Outside/D.md';
const api={source:'api',stage:'submit',clock_ms:1767225600000,validation:'off'};
const action=(path,tags)=>({op:'update',path,patch:{tags}});
const edit=(id,tags)=>({op:'update',id,patch:{tags}});
const denied=e=>e.cause?.error?.details?.reason==='duplicate_value';

for(const [label,{engine,start,history}] of Object.entries(engines)){
  test(label+' existing duplicates tolerate unrelated edits, reordered sets, shrinking and local repeats',async t=>{
    const initial=files('type',{[a]:note({tags:['old','mine','old']}),[b]:note({tags:['theirs','old']}),[c]:note({tags:[null]})});
    const db=await start(initial);
    t.after(()=>db.close());
    for(const tags of [['mine','old'],['old','mine','new'],['new',null,null],['new','new']]){
      const accepted=await db.run(action(a,tags));
      assert.equal(accepted.valid,true);
    }
    const prior=await db.snapshot(),version=db.version;
    for(const tags of [['new','old'],['theirs'],['theirs','theirs'],['old',null,'old']]){
      const changed=await db.run(action(a,tags));
      assert.equal(changed.valid,false);
      assert.deepEqual(changed.results[0].error.details.paths,[b]);
      assert.equal(changed.results[0].issues[0].field,'tags');
    }
    assert.equal(db.version,version);
    assert.deepEqual(await db.snapshot(),prior);
  });

  test(label+' compare writes from either side, including entry into a glob on rename',async t=>{
    for(const scope of ['type','collection','path_glob']){
      const initial=files(scope,{[a]:note({tags:['taken']}),[b]:note({tags:['plain']},false),
        [c]:note({tags:['plain']},false),[d]:note({tags:['taken']},false)});
      const db=await start(initial),h=await history({files:initial});
      t.after(async()=>{await db.close();await h.close();});
      const version=h.version;
      const update=await db.plan(action(b,['taken']));
      assert.equal(update.valid,scope==='type');
      if(!update.valid)assert.deepEqual(update.results[0].error.details.paths,[a]);
      assert.equal((await db.plan(action(a,['plain']))).valid,scope==='type');
      assert.equal((await db.plan(action(c,['plain','ok']))).valid,true);
      const first=await h.query();
      if(scope==='type')await h.preview(edit(b,['taken']),api);
      else{
        await assert.rejects(h.append(edit(b,['taken']),api),denied);
        await assert.rejects(h.append([{op:'update',id:c,patch:{flag:true}},edit(a,['plain'])],api),denied);
        assert.equal((await h.read(c)).frontmatter.flag,undefined);
      }
      const move={op:'rename',from:d,to:'Here/D.md'};
      assert.equal((await db.plan(move)).valid,scope!=='path_glob');
      if(scope==='path_glob')await assert.rejects(h.append({...move,id:d},api),denied);
      else await h.preview({...move,id:d},api);
      assert.deepEqual(await h.query(),first);
      assert.equal(h.version,version);
    }
  });

  test(label+' a record newly governed by a type checks other untyped members',async t=>{
    const initial=files('collection',{[a]:note({tags:['x']},false),[b]:note({tags:['x']},false)});
    const db=await start(initial),h=await history({files:initial});
    t.after(async()=>{await db.close();await h.close();});
    const promote={op:'update',patch:{type:'entry'}};
    const result=await db.plan({...promote,path:a});
    assert.equal(result.results[0].error.code,'duplicate_value');
    await assert.rejects(h.append({...promote,id:a},api),denied);
    const document=note({tags:['x']});
    await h.append({op:'document',id:a,base:{path:a,document:initial[a]},new:{path:a,document}},{source:'external'});
    assert.equal((await h.holder(a)).document,document);
    await h.append({op:'update',id:a,patch:{status:'edited'}},api);
    await h.append(edit(b,['other']),api);
    await assert.rejects(h.append(edit(b,['x']),api),denied);
  });

  test(label+' first offline claim wins a nested value, rejected request is still readable',async()=>{
    for(const [selector,patch] of [
      ['authors[].name',v=>({authors:[{name:v}]})],
      ['/tags/0',v=>({tags:[v]})],
      ['/key~1id',v=>({'key/id':v})],
    ]){
      const initial={files:files('collection',{[a]:note(patch('one')),[b]:note(patch('two'))},selector)};
      const options={collection:'survey',initial};
      const l=new Replica(engine,{...options,device:'north'}),r=new Replica(engine,{...options,device:'south'});
      const log=new ReplicaLog(engine,options);
      assert.equal(l.submit('m1',{op:'update',id:a,patch:patch('shared')},{validation:'off'}).state,'pending');
      assert.equal(r.submit('m2',{op:'update',id:b,patch:patch('shared')},{validation:'off'}).state,'pending');
      await l.sync(log);await r.sync(log);
      const after=Replica.restore(engine,r.serialize()).view();
      assert.equal(after.head.seq,1);assert.equal(after.pending,0);
      assert.equal(after.rejections.m2.problem.reason,'duplicate_value');
      assert.deepEqual(after.rejections.m2.request.mutation.ops[0].patch,patch('shared'));
      assert.equal(after.visible.files[b],initial.files[b]);
      assert.deepEqual(after.confirmed,l.view().confirmed);
    }
  });
}
