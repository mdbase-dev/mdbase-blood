import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {snapshot,path} from '../scripts/bench-data.mjs';
import {openIndexedSession} from '../lib/indexed.mjs';
import {QueryTable} from '../lib/query-table.mjs';
import {instant,seed} from '../scripts/rust-collection.mjs';
import {openNativeSession} from '../lib/node.mjs';
const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const wasm=await WebAssembly.compile(readFileSync(executable+'.wasm'));
const clock={now:()=>instant,seed:()=>seed};
const selective={types:['Task'],where:'title == "Task 000003"',select:['title','priority','types','file.path']};
const anyTask={types:['task'],where:'priority >= 2',order_by:[{field:'priority',direction:'desc'}],limit:3};
for(const backend of ['native','wasm']){
  const opts=backend==='native'?{backend,executable,...clock}:{backend,wasm,...clock};
  async function pair(t,files,settings={}){
    const ref=await openNativeSession(files,{...clock,executable,mtimes:settings.mtimes});
    t.after(()=>ref.close());
    const db=await openIndexedSession(files,{...opts,...settings});
    t.after(()=>db.close());
    const compare=async (query,mode='sqlite')=>{
      const got=await db.query(query);
      assert.deepEqual(got,await ref.query(query));
      assert.equal(db.stats().last,mode,JSON.stringify({query,stats:db.stats()}));
      assert.equal(db.stats().problem,null);
      return got;
    };
    return {db,ref,compare};
  }
  test(backend+' count and order are indexed, intervals use kind guards and missing titles keep diagnostics',async t=>{
    const files=snapshot(151,false);
    files['other.md']='---\npriority: wrong\n---\n';
    const {db,ref,compare}=await pair(t,files);
    await compare({...selective,'x-blood-full-scan':true},'shape');
    const detail=await db.explainIndex(selective);
    assert.ok(detail.supported);
    assert.ok(detail.count.some(s=>s.includes('SEARCH records USING')));
    assert.ok(detail.window.some(s=>s.includes('SEARCH records USING')));
    assert.deepEqual((await compare(selective)).paths,[path(3)]);
    assert.equal(db.stats().hydrated,1);
    assert.deepEqual((await compare(anyTask)).paths,[path(4),path(9),path(14)]);
    await compare({...anyTask,limit:0});
    await compare({...anyTask,offset:1000});
    await compare({...anyTask,offset:17,include_body:true,select:['types','raw.status','file.body','file.mtime']});
    const bad=await compare({where:'priority >= 2',limit:1},'coverage');
    assert.equal(bad.diagnostics.length,1);
    assert.equal(bad.diagnostics[0].path,'other.md');
    const absent=await compare({where:'record.title == "x"',offset:200},'coverage');
    assert.equal(absent.diagnostics[0].path,'other.md');
    assert.equal((await compare({where:'title == null'})).meta.total_count,1);
    await compare({where:'record.title in []'},'diagnostics');
    await compare({where:'file.path > 1'},'diagnostics');
    await compare({where:'true || record.title == "x"'},'coverage');
    await compare({where:'status == "open"',order_by:[{field:'due'}],offset:111,limit:8});
    await compare({where:'file.path != "bad"',order_by:[{field:'file.path',direction:'desc'}]});
    await compare({where:'"Task 000002" <= title && title < "Task 000010"',types:['TASK']});
    await compare({types:['unknown']});
    await compare({where:'file.body.lower().contains("task 000003")',include_body:true});
    await compare({where:'has(file.mtime)'});
    const byTime=await db.explainIndex({where:'has(file.mtime)'});
    assert.ok(byTime.count.some(step=>step.includes('SEARCH')&&step.includes('by_mtime')));
    await compare({where:'status.startsWith("o")'},'expression');
    await compare({where:'due == "2027-01-01"'},'field');
    await compare({group_by:[{field:'status'}]},'shape');
    await compare({select:[{name:'name',expr:'file.name'}]},'shape');
    const debug={where:'status == "done"','x-blood-candidates':true};
    // Warm this independent in-session cache before comparing reuse stats.
    assert.equal((await db.query(debug)).meta['x-blood-candidates'].mode,'build');
    await ref.query(debug);
    await compare(debug,'shape');
    await assert.rejects(db.query({where:'1 >'}),/invalid_query/);
    await compare(selective);
    assert.equal(db.stats().invalidations,0);
  });
  test(backend+' sparse projection tolerates wide cells but refuses to prune them',async t=>{
    const files=snapshot(16,false);
    files[path(5)]=files[path(5)].replace('Task 000005','a'.repeat(600));
    const {db,ref,compare}=await pair(t,files,{index:{fields:['status','priority','title'],max_bytes:16,body:false}});
    await compare(selective,'coverage');
    await compare({order_by:[{field:'title'}]},'coverage');
    await compare({where:'file.body.lower().contains("task")'},'body');
    await compare({where:'points == 3'},'column');
    await compare(anyTask);
    const delta={[path(5)]:null};
    assert.deepEqual(await db.sync(delta),await ref.sync(delta));
    await compare(selective);
    assert.equal(db.stats().patches,1);
    assert.equal(db.stats().projected,16);
    assert.equal(db.stats().records,15);
    assert.ok((await db.rebuild()).generation);
    await compare(selective);
  });
  test(backend+' integers, mixed sort kinds, UTF-8, dotted keys and SQL syntax are round-tripped as bytes',async t=>{
    const name="x, path DESC) --";
    const files={};
    const values=['null','-9223372036854775808','-0.01','9007199254740992','9007199254740993',
      '9223372036854775807','true','false','"é"','"é"','{}','[a, b]','[a]','"𐀀"','"４"'];
    for(const [i,num] of values.entries()){
      const raw=i%2?'needs -- work':"needs ' work";
      files['é '+i+'.md']="---\nn: "+num+"\n'"+name+"': "+JSON.stringify(raw)+"\n'a.b': "+i+"\n---\nΣΟΣ İ\u0000\n";
    }
    const {db,compare}=await pair(t,files,{index:{fields:['n','a.b',name]}});
    for(const direction of ['asc','desc'])
      await compare({order_by:[{field:'n',direction}],select:['n','file.path']});
    assert.deepEqual((await compare({where:'n == 9007199254740993',select:['n']})).paths,['é 4.md']);
    assert.deepEqual((await compare({where:'record["a.b"] == 3'})).paths,['é 3.md']);
    const where='record['+JSON.stringify(name)+'] == "needs \' work"';
    assert.equal((await compare({where})).paths.length,8);
    await compare({where:'n == "x\') OR 1 --"'});
    await compare({where:'n in [true, 1, "４", null]'});
    assert.equal(db.stats().invalidations,0);
  });
  test(backend+' a failed cache transaction does not invalidate or repeat the user commit',async t=>{
    const {db,ref,compare}=await pair(t,snapshot(8,true));
    const injected=t.mock.method(QueryTable.prototype,'load',()=>{throw Error('cache unavailable');},{times:1});
    const head=db.version;
    assert.deepEqual(await db.update(path(0),{title:'After'}),await ref.update(path(0),{title:'After'}));
    assert.equal(injected.mock.callCount(),1);
    assert.equal(db.version,head+1);
    assert.equal(db.stats().indexedVersion,null);
    assert.equal(db.stats().problem,'cache unavailable');
    const q={where:'title == "After"',select:['title']};
    assert.deepEqual(await db.query(q),await ref.query(q));
    assert.equal(db.stats().last,'unavailable');
    assert.equal((await db.rebuild()).indexedVersion,db.version);
    await compare(q);
    assert.equal(db.stats().invalidations,1);
  });
  test(backend+' body size coverage counts folded UTF-8 bytes and recovers after a smaller edit',async t=>{
    const blob='İ'.repeat(349526);
    const {db,ref,compare}=await pair(t,{'long.md':'needles\n'+blob,'short.md':'needle\n'});
    const q={where:'file.body.lower().contains("needle")'};
    const batch=await db.indexRows({paths:['long.md']});
    assert.deepEqual(batch.rows[0].body,{error:'too_wide'});
    const a=await compare(q,'coverage');
    assert.deepEqual(a.paths,['long.md','short.md']);
    await compare({where:'file.path == "long.md"'});
    const update={'long.md':'none\n'};
    assert.deepEqual(await db.sync(update),await ref.sync(update));
    assert.deepEqual((await compare(q)).paths,['short.md']);
  });
  test(backend+' session writes update the index in order and preserve failed preconditions',async t=>{
    const files=snapshot(40,true);
    const {db,ref,compare}=await pair(t,files);
    const first=db.version;
    const original=db.stats().generation;
    const changes={[path(3)]:files[path(3)].replace('Task 000003','Retitled')};
    const [before,middle,after]=await Promise.all([
      db.query(selective),db.sync(changes,{ifVersion:first}),db.query(selective)
    ]);
    assert.deepEqual(before.paths,[path(3)]);
    assert.deepEqual(after.paths,[]);
    assert.deepEqual(middle,await ref.sync(changes));
    assert.equal((await db.sync({[path(3)]:null},{ifVersion:first})).valid,false);
    assert.equal(db.stats().projected,41);
    const stamp={mtimes:{[path(8)]:20,[path(3)]:-3000}};
    assert.deepEqual(await db.sync({},stamp),await ref.sync({},stamp));
    await compare({where:'has(file.mtime)',order_by:[{field:'file.mtime'}],select:['file.mtime']});
    assert.equal(db.stats().projected,43);
    const ops=[
      {op:'update',path:path(8),patch:{title:'Revised'}},
      {op:'rename',from:path(1),to:'Tasks/🚗.md'},
      {op:'create',path:'Tasks/New.md',frontmatter:{title:'New',type:'task',status:'open'}},
      {op:'delete',path:path(25)}
    ];
    const plan=await db.plan(ops);
    assert.ok(plan.valid);
    assert.equal(db.stats().projected,43);
    const batch=await db.run(ops);
    assert.ok(batch.valid);
    assert.deepEqual(batch,await ref.run(ops));
    assert.equal(db.stats().projected,43+Object.values(batch.changes).filter(v=>v!==null).length);
    await compare({where:'title in ["Revised","New"]',select:['priority','title','file.mtime']});
    await compare({where:'file.body.lower().contains("🚗.md")'});
    assert.equal(db.stats().generation,original);
    const config={'mdbase.yaml':files['mdbase.yaml'].replace('UTC','Australia/Melbourne')};
    assert.deepEqual(await db.sync(config),await ref.sync(config));
    assert.notEqual(db.stats().generation,original);
    assert.equal(db.stats().rebuilds,2);
    await compare(anyTask);
    const saved=db.stats();
    assert.equal((await db.sync({'mdbase.yaml':'bad: ['})).valid,false);
    assert.deepEqual(db.stats(),saved);
    await compare(anyTask);
    assert.deepEqual(await db.snapshotWithTimes(),await ref.snapshotWithTimes());
    const pending=db.query(selective);
    const closing=db.close();
    await pending;
    await closing;
    await assert.rejects(db.query(),/closed/);
  });
}
