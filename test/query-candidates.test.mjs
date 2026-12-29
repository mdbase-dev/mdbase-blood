import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {Collection,openNativeSession,wasmEngine,wasmSessions} from '../lib/node.mjs';
import {snapshot,path} from '../scripts/bench-data.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const module=await WebAssembly.compile(readFileSync(binary+'.wasm'));
const engine=await wasmEngine(module);
const options={native:files=>openNativeSession(files,{executable:binary}),wasm:await wasmSessions(module)};
const files=snapshot(8,true);
const query={types:['TASK'],where:'status == "open" && priority > 2 && due <= "2027-01-05"'};

test('explain from both CLIs and Collection uses the same provider-independent plan',()=>{
  const db=new Collection(engine,files);
  const expected=db.explain(query);
  assert.equal(expected.exact,false);
  assert.deepEqual(expected.candidate,{kind:'and',terms:[
    {kind:'type',name:'task'},
    {kind:'compare',field:{source:'persisted',keys:['status']},operator:'eq',value:'open',pruning:'exact'},
    {kind:'compare',field:{source:'persisted',keys:['due']},operator:'le',value:'2027-01-05',pruning:'iso_date'}
  ]});
  const commands=[[binary,[]]];
  if(!process.env.MDBASE_DEV)commands.push([process.execPath,['bin/mdbase-blood.mjs']]);
  for(const [cli,flags] of commands){
    const cmd=spawnSync(cli,[...flags,'-C','examples/tasks','explain','--type','TASK','--where',query.where],{encoding:'utf8'});
    assert.equal(cmd.status,0,cmd.stderr);
    assert.deepEqual(JSON.parse(cmd.stdout),expected);
  }
});

for(const [backend,start] of Object.entries(options)){
  test(backend+' candidate filters account for missing values, defaults, aliases and negation',async t=>{
    const db=await start(files);
    t.after(()=>db.close());
    const check=async(options,exact,paths)=>{
      const plan=await db.explain(options);
      assert.equal(plan.exact,exact);
      const hits=await db.execute({...options,op:'query_candidates'});
      assert.deepEqual(hits.paths,paths);
      assert.equal(hits.exact,exact);
      const matches=await db.query(options);
      for(const p of matches.paths)assert.ok(hits.paths.includes(p),p);
      if(exact)assert.deepEqual(hits.paths,matches.paths);
    };
    const all=Array.from({length:8},(_,i)=>path(i));
    await check(query,false,[1,2,3].map(path));
    await check({where:'!(status != "done")'},true,[0,4].map(path));
    await check({where:'!(raw.status != "done")'},false,all);
    await check({where:'priority == "low" || status == "done"'},false,all);
    await check({where:'priority == "low" && status == "done"'},false,[0,4].map(path));
    await check({where:'file.hasLink("[[Tasks/000000]]")'},false,[path(7)]);
    await check({where:'file.body.lower().contains("task 000007")'},false,[path(7)]);
    const req=(await db.explain({select:[{name:'y',expr:'file["mt"+"ime"]'}],
      projections:{x:'[file].map(f, f.tags)'},where:'today() == today() && file.hasLink("[[Todo]]")'})).requirements;
    assert.deepEqual(req,{body:true,links:true,mtime:true,time_dependent:true,effective:true,context:false});
    await db.sync({[path(4)]:'---\nactive: true\n---\n'});
    await check({where:'status != "open"'},true,[0,4].map(path));
    const bad=await db.plan({op:'explain_query',group_by:[{field:'file.mtime'}]});
    assert.equal(bad.valid,false);
    assert.equal(bad.results[0].error.code,'query_profile_unavailable');
  });
}

const profile='x-blood-candidates';
for(const [backend,start] of Object.entries(options)){
  test(backend+' reuse selective posting lists across mixed edits, whole views and cached order changes',async t=>{
    const docs=snapshot(120,false);
    const db=await start(docs);
    t.after(()=>db.close());
    const check=async (query,mode,n)=>{
      const actual=await db.query({...query,[profile]:true});
      const stats=actual.meta[profile];
      assert.equal(stats.mode,mode);
      assert.equal(stats.evaluated,n);
      delete actual.meta[profile];
      const expected=engine({op:'collection',files:docs,operations:[{...query,op:'query'}]}).results[0];
      assert.deepEqual(actual,expected);
      return actual;
    };
    await check({where:'title == "Task 000100"'},'build',1);
    await check({where:'title == "Task 000007"'},'reuse',1);
    await check({where:'title == "Task 000007"'},'window',0);
    await check({where:'title == "Task 000007" || title == "Task 000100"',group_by:[{field:'priority'}]},'reuse',2);
    await check({where:'title == "Task 000100" && 1 / 0 == 1'},'reuse',1);
    await check({where:'title == "Task 000100"',projections:{fails:'1 / 0'}},'scan',120);
    await check({where:'file.path == "Tasks/000007.md"'},'path',1);
    const change={
      [path(2)]:null,[path(3)]:null,[path(7)]:docs[path(7)].replace('Task 000007','Fresh'),
      [path(121)]:docs[path(2)].replace('Task 000002','Fresh')
    };
    assert.equal((await db.sync(change)).valid,true);
    Object.assign(docs,change);
    delete docs[path(2)];
    delete docs[path(3)];
    assert.deepEqual((await check({where:'title == "Fresh"'},'reuse',2)).paths,[path(7),path(121)]);
    await check({where:'title == "Task 000002"'},'reuse',0);
    await check({where:'title == "Task 000007"'},'window',2);
    await check({where:'title == "Fresh" && 1 / 0 == 1'},'reuse',2);
    await check({where:'title == "Fresh" || title == "Fresh"'},'reuse',2);
    const invalid=await db.plan({op:'query',context:{this:{path:'missing.md'}},types:['nothing']});
    assert.equal(invalid.results[0].error.code,'context_not_found');
    assert.equal(invalid.results[0].diagnostics.length,1);
    const match=await check({where:'this.file.path == file.path',context:{this:{path:'tasks/000007.MD'}}},'scan',119);
    assert.deepEqual(match.paths,[path(7)]);
  });
}
