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
