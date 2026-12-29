import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession,wasmSessions} from '../lib/node.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const open={
  native:files=>openNativeSession(files,{executable:binary}),
  wasm:await wasmSessions(readFileSync(binary+'.wasm'))
};
const config='spec_version: "0.3.0"\nsettings:\n  id_field: uid\n';
const evaluate=(db,path,expression='file.backlinks')=>db.execute({op:'evaluate_cel',path,expression}).then(x=>{
  assert.deepEqual(x.diagnostics,[]);
  return x.value;
});
const incoming={select:[{name:'refs',expr:'file.backlinks'}]};
const graph=async db=>Object.fromEntries((await db.query(incoming)).results.map(r=>[r.path,r.values.refs]));

for (const [backend,start] of Object.entries(open)) {
  test(backend+' backlinks deduplicate per source, including self-links, embeds and ID reassignment',async t=>{
    const db=await start({'mdbase.yaml':config,
      'B/self.md':'[[B/self]] [[B/self]] [[token]]',
      'from.md':'---\nref: "[[token]]"\n---\n![[token]] [[token]]',
      'a.md':'---\nuid: token\n---\n',
      'b.md':'---\nuid: other\n---\n'
    });
    t.after(()=>db.close());
    const original={'B/self.md':['[[B/self]]'],'from.md':[],'a.md':['[[B/self]]','[[/from]]'],'b.md':[]};
    assert.deepEqual(await graph(db),original);
    assert.deepEqual(await evaluate(db,'a.md'),original['a.md']);
    assert.equal(await evaluate(db,'from.md','file.hasLink("[[a]]")'),true);
    await db.update('b.md',{uid:'token'});
    assert.deepEqual(await evaluate(db,'a.md'),[]);
    assert.deepEqual(await graph(db),{...original,'a.md':[]});
    await db.update('a.md',{uid:'other'});
    assert.deepEqual(await graph(db),{...original,'a.md':[],'b.md':original['a.md']});
    assert.equal(await evaluate(db,'from.md','file.hasLink("[[b]]")'),true);
    assert.equal(await evaluate(db,'from.md','link("[[token]]").asFile().file.path'),'b.md');
  });
  test(backend+' backlinks follow content sync, planned writes, discarded drafts and new target paths',async t=>{
    const db=await start({'a.md':'','b.md':'','link.md':'---\nref: "[[a]]"\n---\n[[extra]]'});
    t.after(()=>db.close());
    const first={'a.md':['[[/link]]'],'b.md':[],'link.md':[]};
    assert.deepEqual(await graph(db),first);
    const update={op:'update',path:'link.md',patch:{ref:'[[b]]'}};
    const pending=await db.plan([update,{op:'query',...incoming}]);
    assert.deepEqual(pending.results[1].results[1].values.refs,['[[/link]]']);
    assert.deepEqual(await graph(db),first);
    const failed=await db.run([update,{op:'delete',path:'missing.md'}]);
    assert.equal(failed.valid,false);
    assert.deepEqual(await graph(db),first);
    await db.run(update);
    assert.deepEqual(await evaluate(db,'a.md'),[]);
    await db.sync({'extra.md':'[[b]]'});
    assert.deepEqual(await graph(db),{'extra.md':['[[/link]]'],'b.md':['[[/extra]]','[[/link]]'],'link.md':[],'a.md':[]});
    await db.sync({'extra.md':null,'link.md':'[[b]] [[b]]'});
    assert.deepEqual(await evaluate(db,'b.md'),['[[/link]]']);
  });
  test(backend+' repeated edits and more than 64 dirty edge lists refresh without stale hits',async t=>{
    const sources=Array.from({length:96},(_,i)=>'N/'+i+'.md');
    const db=await start({'First.md':'','Next.md':'',...Object.fromEntries(sources.map(p=>[p,'[[First]]']))});
    t.after(()=>db.close());
    const all=sources.slice().sort().map(p=>'[['+p.slice(0,-3)+']]');
    assert.deepEqual(await evaluate(db,'First.md'),all);
    for (const link of ['[[Next]]','[[First]]','[[First]] [[Next]]'])
      await db.sync({[sources[0]]:link});
    assert.deepEqual(await evaluate(db,'First.md'),all);
    assert.deepEqual(await evaluate(db,'Next.md'),['[[N/0]]']);
    await db.sync(Object.fromEntries(sources.map(p=>[p,'[[Next]]'])));
    assert.deepEqual(await evaluate(db,'Next.md'),all);
    assert.deepEqual(await evaluate(db,'First.md'),[]);
  });
}
