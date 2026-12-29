import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession,wasmSessions,wasmEngine,nativeEngine,Collection} from '../lib/node.mjs';
const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const engines={native:nativeEngine(binary),wasm:await wasmEngine(bytes)};
const sessions={native:files=>openNativeSession(files,{executable:binary}),wasm:await wasmSessions(bytes)};
const template=Object.fromEntries(['_types/base.md','_contracts/base.md','mdbase.yaml'].map(key=>
  [key,readFileSync('examples/bases/'+key,'utf8')]));
const note='Notes/A.md',other='Notes/B.md',path='Views/Pick.base';
const header='---\ntags: [inbox]\n---\n';
const source=header+'Sure #known and **#maybe**\n';
const tags=['#known','#maybe','#inbox'];
const board='filters: file.inFolder("Notes")\nviews:\n  - type: table\n    order: [file.tags]\n'+
 '  - type: table\n    filters: file.hasTag("maybe")\n    order: [file.tags]\n';
const options={window:{offset:0,limit:2},now_ms:1781075828070,'x-blood-index':true};
for(const [backend,start] of Object.entries(sessions)){
  const engine=engines[backend];
  test(backend+' requires current revision, exact names, deduplicated spelling and all known tags',async t=>{
    const files={...template,[path]:board,[note]:source,[other]:'#else\n'};
    const cold=new Collection(engine,files);
    const db=await start(files);
    t.after(()=>db.close());
    const revision=cold.read(note).revision;
    const observed=(values=tags,token=revision,key=note)=>({[key]:{tag_capture:{revision:token,tags:values}}});
    const query=(observations,index=0,extra={})=>db.executeBase(path,{...options,index,observations,...extra});
    assert.deepEqual((await query({})).rows[0].cells,[{unavailable:'file_tags_not_captured'}]);
    await assert.rejects(query({},1),/file_tags_not_captured/);
    for(const invalid of [['#known'],['#inbox'],['#known','#inbox','#made_up'],[...tags,'#maybe'],
      ['#known','#inbox',7],['#known','#inbox','maybe'],null,'#known']){
      await assert.rejects(query(observed(invalid)),/file_tag_capture/);
    }
    await assert.rejects(query(observed(tags,'sha256:'+'0'.repeat(64))),/file_tag_revision/);
    await assert.rejects(query(observed(tags,revision,'Missing.md')),/file_tag_source/);
    await assert.rejects(query(observed([],cold.read(other).revision,other)),/file_tag_capture/);
    const capture=observed();
    const first=await query(capture,1);
    assert.equal(first['x-blood-index'],'build');
    assert.equal(first.matched,1);
    assert.deepEqual(first.rows[0].cells,[{value:tags}]);
    assert.equal((await query(capture,1))['x-blood-index'],'reuse');
    const absent=await query(observed(['#known','#inbox']),1);
    assert.equal(absent.matched,0);
    assert.equal(absent['x-blood-index'],'build');
    assert.equal((await query(capture,1)).matched,1);
    assert.deepEqual(cold.executeBase(path,{index:1,observations:capture}).rows,first.rows);
    const change={ [other]:'#else\n\n#maybe\n' };
    assert.ok((await db.sync(change)).valid);
    const refreshed=await query(capture,1);
    assert.equal(refreshed['x-blood-index'],'refresh');
    assert.equal(refreshed.matched,2);
    assert.ok((await db.sync({[note]:source.replaceAll('\n','\r\n')})).valid);
    await assert.rejects(query(capture,1),/file_tag_revision/);
    const later=(await db.read(note)).revision;
    assert.notEqual(later,revision);
    assert.equal((await query(observed(tags,later),1)).matched,2);
    assert.ok((await db.sync({[note]:null})).valid);
    await assert.rejects(query(observed(tags,later),1),/file_tag_source/);
    assert.equal((await query({},1)).matched,1);
  });

  test(backend+' partitions heterogeneous groups in first encounter order with stable page identities',async t=>{
    const view='filters: file.inFolder("Notes")\nviews:\n  - type: table\n    order: [file.name]\n'+
      '    groupBy: {property: projects, direction: ASC}\n';
    const doc=value=>'---\nprojects: '+JSON.stringify(value)+'\n---\n';
    const same='Notes/C.md',last='Notes/D.md';
    const files={...template,[path]:view,[note]:doc('z'),[other]:doc('a'),[same]:doc('z'),[last]:doc('b')};
    const db=await start(files);
    t.after(()=>db.close());
    const page=(group_order,offset=0,limit=4)=>db.executeBase(path,{...options,group_order,window:{offset,limit}});
    const keys=result=>result.groups.map(g=>g.key);
    assert.deepEqual(keys(await page('view')),['a','b','z']);
    assert.deepEqual(keys(await page('first_seen')),['z','a','b']);
    const second=await page('first_seen',2,2);
    assert.equal(second['x-blood-index'],'reuse');
    assert.deepEqual(keys(second),['z','b']);
    assert.deepEqual(second.window.groups.map(g=>[g.ordinal,g.row_ordinals]),[[0,[1]],[2,[0]]]);
    await assert.rejects(page('first'),/group_order/);
    const changed={ [note]:doc([]) };
    assert.ok((await db.sync(changed)).valid);
    const refreshed=await page('first_seen');
    assert.deepEqual(keys(refreshed),[[],'a','z','b']);
    assert.equal(refreshed['x-blood-index'],'refresh');
    await assert.rejects(page('view'),/mixed_ordering_types/);
    const fresh=new Collection(engine,{...files,...changed});
    assert.deepEqual(fresh.executeBase(path,{group_order:'first_seen'}).groups,refreshed.groups);
    assert.throws(()=>fresh.executeBase(path),/mixed_ordering_types/);
  });
}
