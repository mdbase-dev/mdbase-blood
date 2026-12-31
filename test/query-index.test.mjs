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
  test(backend+' retains file and nested sort keys across body, field, time and inventory changes',async t=>{
    const body=(rank,tail)=>'---\nstatus: open\ncontext: {rank: '+rank+'}\n---\n'+tail;
    const files={'b/B.md':body(1,'#blue'), 'a/C.md':body(3,'#blue #green'),'a/11.md':body(2,'hello')};
    const db=await start(files);
    t.after(()=>db.close());
    const request=(field,direction='asc')=>({
      where:'status == "open"',order_by:[{field,direction},{field:'file.path',direction:'desc'}],
      limit:2,select:['file.path','file.mtime','file.tags','context.rank'],[name]:true,
    });
    for(const field of ['file.path','file.name','file.basename','file.folder','file.ext',
        'file.mtime','file.tags','file.body','context.rank','raw.context.rank']){
      async function compare(mode){
        const fast=await db.query(request(field));
        assert.equal(fast.meta[name]?.mode,mode,field);
        delete fast.meta[name];
        const scan=await db.query({...request(field),'x-blood-full-scan':true});
        assert.deepEqual(fast,scan,field);
      }
      await compare('build');
      await compare('reuse');
      await db.sync({},{mtimes:{'a/C.md':800,'b/B.md':2,'a/11.md':4}});
      await db.sync({},{mtimes:{'a/C.md':1}});
      await compare('refresh');
      await db.sync({'a/C.md':body(0,'#tag #three '+field)});
      await compare('refresh');
      await db.sync({'a/11.md':null,'z.md':body(0,'00')});
      await compare('refresh');
      await db.sync({'a/11.md':files['a/11.md'],'z.md':null});
      await compare('refresh');
    }
  });

  test(backend+' range and list postings prune only typed matches and preserve exceptional rows',async t=>{
    const sources=snapshot(256,false);
    // Make one pair of keys coincide, another prefix compare equal up to
    // an accent, and keep one row whose comparisons raise diagnostics.
    const custom=(title,tags)=>'---\n'+JSON.stringify({type:'task',title,tags})+'\n---\nExample\n';
    sources[path(0)]=custom('é',['!','!']);
    sources[path(1)]=custom('é',['!']);
    sources[path(2)]=custom('éé',['']);
    sources[path(3)]=custom(0,0);
    const db=await start(sources);
    t.after(()=>db.close());
    const report='x-blood-candidates';
    const probe=async(where,count,indexed=true,extra={})=>{
      const op={where,limit:4,select:['file.path','title'],...extra};
      const out=await db.query({...op,[report]:true});
      assert.ok(out.valid,where);
      const data=out.meta[report];
      delete out.meta[report];
      assert.deepEqual(out,await db.query({...op,'x-blood-full-scan':true}),where);
      assert.equal(out.meta.total_count,count,where);
      assert.equal(data.indexed,indexed,where+' '+JSON.stringify(data));
      if(indexed)assert.equal(data.evaluated,count+1,where+' '+JSON.stringify(data));
    };
    await probe('"é" <= title && title <= "é"',2);
    await probe('title > "é"',1);
    await probe('"é" > title && title >= "é"',0);
    await probe('title >= "éé" && title < "é"',0);
    await probe('title > "éé"',0);
    await probe('tags.exists(t,t == "!")',2);
    await probe('"" in tags',1);
    await probe('tags.exists(v, "task" == v)',252,false);
    await probe('title <= "éé"',255,false);
    // Force a new lookup after each change. The grouped plan has no
    // window cache and so cannot conceal a stale posting.
    const grouped={group_by:[{field:'type'}],summaries:[{function:'count',field:'title'}]};
    const interval='title >= "é" && title < "éé"';
    const member='tags.exists(x, "!" == x)';
    for(let i=0;i<16;i++){
      const update=i%4===0?null:custom('µ'+i,['new'+i]);
      const delta={[path(0)]:update,[path(1)]:update,[path(4)]:custom('é',['!','!'])};
      assert.ok((await db.sync(delta)).valid);
      await probe(interval,1,true,grouped);
      await probe(member,1,true,grouped);
      assert.ok((await db.sync({[path(0)]:sources[path(0)],[path(1)]:sources[path(1)],[path(4)]:sources[path(4)]})).valid);
      await probe(interval,2,true,grouped);
      await probe(member,2,true,grouped);
    }
    const long='λ'.repeat(129);
    assert.ok((await db.sync({[path(3)]:custom(long,[long]),[path(4)]:custom(long,[long])})).valid);
    await probe('title > "éé"',2,false,{projections:{all:'title'}});
    await probe('title >= "é" && title < "éé"',2,false,{projections:{check:'1 / 0'}});
    const wide=await db.query({where:'title > "éé"',[report]:true,summaries:[{function:'count',field:'title'}]});
    assert.deepEqual(wide.paths,[path(3),path(4)]);
    assert.equal(wide.meta[report].evaluated,2);
    assert.equal(wide.meta[report].indexed,true);
  });

  test(backend+' scans the same snapshot without using or replacing resident query indexes',async t=>{
    const files=snapshot(512,false);
    const db=await start(files);
    t.after(()=>db.close());
    const candidate='x-blood-candidates';
    const request={...query,where:'title == "Task 000503"',[name]:true,[candidate]:true};
    const usual=await db.query(request);
    assert.ok(usual.meta[candidate].indexed);
    assert.equal(usual.meta[candidate].evaluated,1);
    assert.deepEqual(usual.paths,[path(503)]);
    const control=async()=>{
      const full=await db.query({...request,'x-blood-full-scan':true});
      assert.deepEqual(full.meta[candidate],{mode:'scan',indexed:false,evaluated:512});
      assert.ok(!Object.hasOwn(full.meta,name));
      delete full.meta[candidate];
      const exact=engine({op:'collection',files,operations:[{...request,[name]:false,[candidate]:false}]}).results[0];
      assert.deepEqual(full,exact);
      return full;
    };
    await control();
    assert.equal((await db.query(request)).meta[name].mode,'reuse');
    files[path(503)]=files[path(503)].replace('Task 000503','Renamed');
    assert.ok((await db.sync({[path(503)]:files[path(503)]})).valid);
    assert.deepEqual((await control()).paths,[]);
    assert.deepEqual((await db.query(request)).paths,[]);
  });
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
    await read({},'refresh',1);
    assert.equal((await db.sync({'mdbase.yaml':'spec_version: broken'})).valid,false);
    await read({},'reuse',0);
    await sync({'Tasks/new.md':null});
    await read({},'reuse',0);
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

test('direct scalar comparisons agree with full CEL including nulls, errors, mixed numbers and typed timestamps',async t=>{
  const raw=['null','true','false','0','-1','-0.0','1','2.0','1.5','9007199254740993','9223372036854775807',
    '"a"','"β"','""','"2026-10-20T08:00"','[1,2]','{a: b}',undefined];
  const sources={'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: America/New_York}\n',
    '_types/event.md':['---','kind: mdbase.type','name: event','version: 1','match: {path_glob: "events/*.md"}',
      'schema:','  dialect: json-schema-2020-12',
      '  value: {type: object, properties: {at: {type: string, format: local-date-time}}}',
      'collection:','  read_defaults: {y: 3}','---',''].join('\n')};
  for(const [i,x] of raw.entries()) sources['events/'+i+'.md']=['---',...(x===undefined?[]:['x: '+x]),
    'at: "2026-11-01T01:30"',...(i%2===0?['y: 0']:[]),'---',''].join('\n');
  const conditions = ['at == "2026-11-01T01:30"','at == "2026-11-01T05:30:00Z"',
    'at != null && y == 3','!(at == null)','false && x / 0 == 2','x / 0 == 2 || true',
    'x == y','x == "β" ? y == 3 : false','x in [true,0,""]','y <= 3 && true','!x','unknown == null'];
  for(const op of ['<','<=','>','>=','==','!=']) for(const v of ['null','true','"a"','1','1.5','2u','9007199254740993']) {
    const expr='x '+op+' '+v;
    conditions.push(expr,v+' '+op+' x','!('+expr+')',expr+' && y == 3','y <= 0 || '+expr);
  }
  const sessions=[];
  for(const start of Object.values(open)) {
    const db=await start(sources);
    sessions.push(db);
    t.after(()=>db.close());
  }
  for(let j=0;j<conditions.length;j+=12) {
    const operations=conditions.slice(j,j+12).map(where=>({op:'query',where,limit:5,select:['at','x','y'],
      order_by:[{field:'x',direction:'desc'}],clock:'2026-11-01T01:00:00Z'}));
    const {results}=engine({op:'collection',files:sources,operations});
    assert.ok(results.every(r=>r.valid));
    for(const db of sessions) {
      const response=await db.plan(operations);
      for(const [i,item] of results.entries()) assert.deepEqual(response.results[i],item,operations[i].where);
    }
  }
});
