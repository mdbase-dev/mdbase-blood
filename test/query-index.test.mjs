import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession, wasmSessions, wasmEngine} from '../lib/node.mjs';
import {snapshot, path, query} from '../scripts/bench-data.mjs';

const binary = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const module = await WebAssembly.compile(readFileSync(binary+'.wasm'));
const engine = await wasmEngine(module);
const open = {native:files=>openNativeSession(files,{executable:binary}), wasm:await wasmSessions(module)};
const note = (i,p,active=true,body='')=>['---','type: task','title: Fixture '+i,
  'priority: '+p, 'status: '+(active?'open':'done'), '---', body].join('\n');
const measured = {...query, 'x-blood-index':true};
const name = 'x-blood-index';

for(const [backend,start] of Object.entries(open)) {
  test(backend+' ordered prefix survives inserts, evictions, dirty ties and out-of-window edits',async t=>{
    const files=snapshot(420,false);
    const db=await start(files);
    t.after(()=>db.close());
    const read=async (options={},mode,n)=>{
      const op={...measured,...options};
      const answer=await db.query(op);
      const stats=answer.meta[name];
      assert.ok(stats);
      if(mode) assert.equal(stats.mode,mode);
      if(n!==undefined) assert.equal(stats.evaluated,n);
      delete answer.meta[name];
      delete op[name];
      const [fresh]=engine({op:'collection',files,operations:[op]}).results;
      assert.deepEqual(answer,fresh);
      return answer;
    };
    const sync=async changes=>{
      const r=await db.sync(changes,{ifVersion:db.version});
      assert.ok(r.valid);
      for(const [p,data] of Object.entries(changes)) {
        if(data===null) delete files[p];
        else files[p]=data;
      }
    };

    const first=await read({},'build',420);
    await read({offset:10,include_body:true,select:['raw.priority','file.name']},'reuse',0);
    // Ignore a rejected transaction, and coalesce multiple changes at one position.
    const rejected=await db.run({op:'update',path:path(0),patch:{status:'other'}});
    assert.equal(rejected.valid,false);
    await read({limit:0},'reuse',0);
    await sync({[path(0)]:note(0,1,true,'version one')});
    await sync({[path(0)]:note(0,1,true,'version two')});
    await read({include_body:true},'refresh',1);
    await read({offset:100},'refill',0);
    await sync(Object.fromEntries(first.paths.map((p,i)=>[p,note(i,5,false)])));
    await read({},'refresh',first.paths.length);

    let random=86;
    const pick=n=>((random=(Math.imul(1103515245,random)+12345)>>>0)>>>5)%n;
    for(let round=0;round<32;round++) {
      const changes={};
      for(let j=0;j<=round%9;j++) {
        const i=pick(420);
        changes[path(i)]=note(i,1+pick(5),pick(3)!==0,'iteration '+round);
      }
      await sync(changes);
      const offset=pick(10)===0?2000:pick(182);
      await read({offset,limit:pick(50),include_body:round%4===0},undefined,Object.keys(changes).length);
      await read({limit:3,offset:0},'reuse',0);
    }
    // More than 64 positions, structural changes and an invalid catalog.
    await sync(Object.fromEntries(Array.from({length:65},(_,i)=>[path(i),note(i,2,true,'mass')])));
    await read({},'build',420);
    await sync({'Tasks/new.md':note(555,1)});
    await read({},'build',421);
    assert.equal((await db.sync({'mdbase.yaml':'spec_version: broken'})).valid,false);
    await read({},'reuse',0);
    await sync({'Tasks/new.md':null});
    await read({},'build',420);
    for(let i=0;i<8;i++) await read({where:'priority <= '+i},'build',420);
    await read({},'build',420);
  });

  test(backend+' a newly invalid predicate cannot hide its warnings in a cached window',async t=>{
    const files={'a.md':'---\nx: 2\n---','b.md':'---\nx: 3\n---'};
    const db=await start(files);
    t.after(()=>db.close());
    const op={where:'10 / x > 0',limit:0,[name]:true};
    assert.equal((await db.query(op)).meta[name].mode,'build');
    const updated = await db.update('b.md',{x:0});
    assert.equal(updated.frontmatter.x,0);
    for(let i=0;i<2;i++) {
      const outcome=await db.query(op);
      assert.equal(outcome.meta[name].mode,'scan');
      assert.equal(outcome.diagnostics.length,1);
      assert.equal(outcome.diagnostics[0].path,'b.md');
    }
    await db.update('b.md',{x:4});
    assert.equal((await db.query(op)).meta[name].mode,'build');
    for(const extension of [{where:'file.name != "a.md"'},{where:'x == today()'},
      {projections:{n:'x * x'}},{select:[{name:'type',expr:'x+5'}]},{group_by:[{field:'x'}]}]) {
      const result=await db.query({...op,...extension});
      assert.equal(result.meta[name],undefined);
    }
  });
}
