// Linux only. Observe the real fsync/fdatasync calls made by both release
// writers. Fail one call synchronously, or die immediately after it and
// recover with the other host. No on-disk timing assumptions are required.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadEngine,nextFiles,openDirectory,recoverDirectory} from '../lib/node.mjs';
import {options} from './journal-operations.mjs';

const cli=resolve(process.env.MDBASE_SYNC_CLI||'build/mdbase');
const library=resolve('build/journal-sync.so');
const engine=await loadEngine('wasm');
if(process.argv[2]==='write'){
  const plan=openDirectory(engine,process.argv[3],options).plan(JSON.parse(process.argv[4]));
  assert.equal(plan.valid,true);
  plan.apply();
}else{
  const update=path=>({op:'update',path,body:'Saved '+path+'\n'});
  const batch=Array.from({length:12},(_,i)=>update('Daily/'+i+'.md'));
  const mixed=[update('A.md'),...batch.slice(0,3),
    {op:'create',path:'Elsewhere/New.md',body:'New\n'},{op:'delete',path:'Elsewhere/Old.md'}];
  const shapes=[
    {name:'one',ops:[batch[0]],parents:['dir']},
    {name:'batch',ops:batch,parents:['dir']},
    {name:'mixed',ops:mixed,parents:['root','dir','dir']},
  ];
  const repeat=(v,n)=>Array(n).fill(v);
  function fixture(home,ops){
    const root=join(home,'notes');
    mkdirSync(root);
    writeFileSync(join(root,'mdbase.yaml'),'spec_version: "0.3.0"\n');
    for(const {op,path} of ops){
      mkdirSync(dirname(join(root,path)),{recursive:true});
      if(op!=='create')writeFileSync(join(root,path),'Prior '+path+'\n',{mode:0o600});
    }
    const snapshot=openDirectory(engine,root,options);
    const proposal=snapshot.plan(ops);
    assert.equal(proposal.valid,true,JSON.stringify(proposal.diagnostics));
    assert.equal(Object.keys(proposal.changes).length,ops.length);
    return {root,prior:snapshot.files,next:nextFiles(snapshot.files,proposal)};
  }
  function run(binary,args,env){
    const result=spawnSync(binary,args,{env:{...process.env,...env},encoding:'utf8',timeout:60000});
    assert.ifError(result.error);
    return result;
  }
  function trial(writer,shape,kind='',number=0,committed=true){
    const home=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','journal-sync-'));
    try{
      const {root,prior,next}=fixture(home,shape.ops);
      const trace=resolve(home,'trace');
      const env={LD_PRELOAD:library,MDBASE_SYNC_TRACE:trace,
        MDBASE_TEST_SYNC_KILL:kind==='kill'?String(number):'',
        MDBASE_TEST_SYNC_EIO:kind==='fail'?String(number):''};
      const result=writer==='native'
        ?run(cli,['-C',root,'run',JSON.stringify(shape.ops.map(op=>({...op,clock:options.now(),seed:options.seed()}))),'--apply'],env)
        :run(process.execPath,[fileURLToPath(import.meta.url),'write',root,JSON.stringify(shape.ops)],env);
      const id=[writer,shape.name,kind,number].join(' ');
      const message=id+' '+result.stderr.slice(-500);
      if(kind==='kill')assert.equal(result.signal,'SIGKILL',message);
      else{
        assert.equal(result.signal,null,message);
        if(kind==='fail')assert.notEqual(result.status,0,message);
        else assert.equal(result.status,0,message);
      }
      const events=readFileSync(trace,'utf8').trim().split('\n').map(line=>line.split(' '));
      assert.deepEqual(events.flatMap((row,i)=>row[4]==='0'?[]:[i+1]),kind==='fail'?[number]:[],id);
      if(kind==='kill')assert.equal(events.length,number,id);
      if(writer==='native')recoverDirectory(engine,root,{apply:true});
      else{
        const recovery=run(cli,['-C',root,'recover','--apply']);
        assert.equal(recovery.status,0,id+' '+recovery.stderr);
      }
      assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false,id);
      const expected=committed?next:prior;
      assert.deepEqual(openDirectory(engine,root,options).files,expected,id);
      for(const path of Object.keys(expected)){
        const stat=statSync(join(root,path));
        assert.equal(stat.nlink,1,id);
        if(path!=='mdbase.yaml'&&Object.hasOwn(prior,path))assert.equal(stat.mode&0o777,0o600,id);
      }
      return events.map(row=>row[2]);
    }finally{rmSync(home,{recursive:true,force:true});}
  }

  for(const writer of ['native','wasm']){
    test(writer+' flushes each changed parent once and backs up before installing',t=>{
      const runs=shapes.map(shape=>{
        const events=trial(writer,shape);
        t.diagnostic(shape.name+' '+events.length+' syncs');
        return {shape,events};
      });
      for(const {shape,events} of runs){
        const staged=shape.ops.filter(o=>o.op!=='delete').length;
        const backups=shape.ops.filter(o=>o.op!=='create').length;
        // The last three are the commit marker, releasing the pins and
        // retiring the directory. The staging directory precedes publish.
        const start=[...repeat('staged',staged),'manifest','dir','root',...repeat('journal-dir',backups)];
        assert.deepEqual(events.slice(0,start.length),start);
        assert.deepEqual(events.slice(-3),['journal-dir','journal-dir','root']);
        assert.deepEqual(events.slice(start.length,-3).sort(),shape.parents.toSorted());
      }
    });
    test(writer+' restores a complete snapshot after errors and deaths at every flush',t=>{
      const shape=shapes[2];
      const events=trial(writer,shape);
      for(const kind of ['kill','fail']){
        for(let i=1;i<=events.length;i++)trial(writer,shape,kind,i,i>=events.length-2);
      }
      t.diagnostic(events.length+' injected I/O errors and '+events.length+' process deaths');
    });
  }
}
