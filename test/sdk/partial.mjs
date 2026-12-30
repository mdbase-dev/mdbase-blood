// allowPartial and mutationIds are public wire fields. The high-level
// client.submit remains atomic. Use the SDK's unmodified codecs here.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {binary,folderFixture,hello,request} from './stdio-fixture.mjs';

function frames(host,f,requests,{apply=true}={}) {
  const input=Buffer.concat([hello([{major:1,minor:3}]),...requests]);
  const args=['serve','--stdio','-C',f.folder,...apply?['--apply']:[],'--state-dir',f.stateDir];
  const child=spawnSync(host,args,{
    input,timeout:30000,maxBuffer:24*1024*1024,
  });
  assert.equal(child.status,0,String(child.error??child.stderr));
  const answers=new sdk.RecordReader().push(child.stdout)
    .map(b=>sdk.wire.clientFrame.dec(sdk.decode(b))).filter(r=>r.kind==='response');
  assert.ok(answers[0]?.result);
  assert.equal(answers.length,requests.length+1);
  return answers.slice(1);
}
const create=(path,id=sdk.uuidv7())=>({kind:'create',path,id,body:path});
const update=(id,title)=>({kind:'update',id,patch:new Map([['title',title]])});
const submit=(params,index=1)=>request(index,'submit',sdk.wire.submitParams.enc({wait:'published',...params}));
const fixture=t=>folderFixture(t,{'mdbase.yaml':'spec_version: "0.3.0"\nname: Batch\n'});
const unpack=answer=>{
  assert.equal(answer.problem,undefined,JSON.stringify(answer.problem));
  return sdk.wire.submitResult.dec(answer.result);
};
const send=(host,f,p,opts={})=>unpack(frames(host,f,[submit(p)],opts)[0]);

test('partial external submits keep source and guards per operation',async t=>{
  const first={kind:'document',id:sdk.uuidv7(),new:{path:'imported.md',doc:'---\r\ntitle: Imported # original\r\n---\r\n'}};
  const last={kind:'document',id:sdk.uuidv7(),new:{path:'new.md',doc:'Last\n'}};
  const ops=[first,update(first.id,'changed'),last],mutationIds=ops.map(()=>sdk.uuidv7());
  const params={ops,allowPartial:true,source:'external',mutationIds,include:{document:true}};
  for(const host of new Set([binary,process.env.MDBASE_REFERENCE_STDIO].filter(Boolean))){
    const f=fixture(t);
    const accepted=send(host,f,params);
    assert.deepEqual(accepted.map(r=>r.mutation),mutationIds);
    // The reference may finish publishing after the first reply.
    const failed=rs=>rs.map(r=>r.state==='rejected');
    assert.deepEqual(failed(accepted),[false,true,false]);
    assert.equal(accepted[1].problem.reason,'external_op');
    const again=send(host,f,params);
    assert.deepEqual(failed(again),failed(accepted));
    const after=await f.open({binary:host,apply:true});
    for(const op of [first,last]){
      assert.equal(f.read(op.new.path),op.new.doc);
      assert.equal((await after.client.get(op.id,{include:params.include})).document,op.new.doc);
    }
    const final=await Promise.all(mutationIds.map(id=>after.client.receipt(id)));
    assert.deepEqual(final.map(r=>r.state),['confirmed','rejected','confirmed']);
    assert.equal(final[1].problem.reason,'external_op');
    await after.close();
  }
});

test('viewer pipes refuse raw external writes and dry runs',t=>{
  const f=fixture(t);
  const op={kind:'document',id:sdk.uuidv7(),new:{path:'only.md',doc:'unchanged\n'}};
  for(const dryRun of [false,true]){
    const [reply]=frames(binary,f,[submit({source:'external',ops:[op],dryRun})],{apply:false});
    assert.equal(reply.problem?.code,'forbidden');
    assert.equal(reply.problem?.reason,'read_only');
    assert.throws(()=>f.read(op.new.path),{code:'ENOENT'});
  }
});

async function exercise(t,host,ops,mutationIds){
  const f=fixture(t),params={ops,mutationIds,allowPartial:true};
  const [a,,,b]=ops;
  const receipts=send(host,f,params);
  assert.deepEqual(receipts.map(r=>r.mutation),mutationIds);
  // Connect can still be publishing when it replies. Compare final states
  // from a second process as well as the submitted decisions.
  assert.deepEqual(receipts.map(r=>r.state==='rejected'),[false,true,false,false]);
  assert.equal(receipts[1].problem.reason,'path_taken');
  assert.equal(receipts[2].records[0].frontmatter.get('title'),'Changed');
  const aText=f.read(a.path),bText=f.read(b.path);
  assert.match(aText,/Changed/);
  assert.match(bText,/b\.md/);
  const again=send(host,f,params);
  assert.deepEqual(again.map(r=>r.state==='rejected'),[false,true,false,false]);
  assert.equal(f.read(a.path),aText);
  assert.equal(f.read(b.path),bText);
  const second=await f.open({binary:host,apply:true});
  const stored=await Promise.all(mutationIds.map(id=>second.client.receipt(id)));
  assert.deepEqual(stored.map(r=>r.state),['confirmed','rejected','confirmed','confirmed']);
  assert.equal((await second.client.get(a.id)).frontmatter.title,'Changed');
  assert.equal((await second.client.get(b.id)).path,b.path);
  await second.close();
  return stored.map(({mutation,state,status,problem},i)=>({
    mutation,state,status,problem,records:receipts[i].recordsrecords?.map(({id,path,frontmatter})=>({id,path,frontmatter})),
  }));
}

test('per-operation submits keep successes on either side of a refusal, with ordered IDs through reopen',async t=>{
  const a=create('a.md');
  const ops=[a,create('a.md'),update(a.id,'Changed'),create('b.md')];
  const ids=ops.map(()=>sdk.uuidv7());
  const blood=await exercise(t,binary,ops,ids);
  if(process.env.MDBASE_REFERENCE_STDIO){
    const reference=await exercise(t,process.env.MDBASE_REFERENCE_STDIO,ops,ids);
    assert.deepEqual(blood,reference);
  }
});

test('partial previews are independent, and the host can allocate a different ID for each group',async t=>{
  const a=create('a.md');
  const ops=[a,update(a.id,'Second')];
  for(const host of new Set([binary,process.env.MDBASE_REFERENCE_STDIO].filter(Boolean))){
    const f=fixture(t);
    const preview=send(host,f,{ops,dryRun:true,allowPartial:true});
    assert.deepEqual(preview.map(r=>r.state),['pending','rejected']);
    assert.equal(preview[1].problem.code,'not_found');
    assert.throws(()=>f.read(a.path),{code:'ENOENT'});
    const mutationIds=preview.map(r=>r.mutation);
    assert.notEqual(mutationIds[0],mutationIds[1]);
    const result=send(host,f,{ops,allowPartial:true,mutationIds});
    assert.deepEqual(result.map(r=>r.state==='rejected'),[false,false]);
    assert.equal(result[1].records[0].frontmatter.get('title'),'Second');
    assert.match(f.read('a.md'),/Second/);
  }
});

test('an incomplete ID list rejects the whole request before the first capture',t=>{
  for(const host of new Set([binary,process.env.MDBASE_REFERENCE_STDIO].filter(Boolean))){
    const f=fixture(t);
    const ops=[create('a.md'),create('b.md')];
    const [reply]=frames(host,f,[submit({ops,allowPartial:true,mutationIds:[sdk.uuidv7()]})]);
    assert.equal(reply.problem?.code,'invalid_request');
    for(const op of ops)assert.throws(()=>f.read(op.path),{code:'ENOENT'});
  }
});

test('all IDs, op fields, permissions and accepted receipt keys are checked before any group',t=>{
  const f=fixture(t);
  const ops=[create('one.md'),create('two.md')];
  const mutationIds=ops.map(()=>sdk.uuidv7());
  const good={ops,allowPartial:true,mutationIds};
  const cases=[
    q=>q.set(1,q.get(5)[0]),
    q=>q.set(4,false),
    q=>q.set(5,[q.get(5)[0],q.get(5)[0]]),
    q=>q.get(5)[1]=new Uint8Array(12),
    q=>q.get(0)[1].set(20,true),
    q=>q.get(0)[1].set(2,12),
  ];
  const malformed=cases.map((corrupt,i)=>{
    const params=sdk.wire.submitParams.enc(good);
    corrupt(params);
    return request(i+1,'submit',new Map([...params].sort(([a],[b])=>a-b)));
  });
  for(const r of frames(binary,f,malformed)){
    assert.ok(['invalid_request','upgrade_required'].includes(r.problem?.code),String(r.id));
  }
  const [refused,preview]=frames(binary,f,[submit(good),submit({...good,dryRun:true},2)],{apply:false});
  assert.equal(refused.problem.code,'forbidden');
  assert.deepEqual(unpack(preview).map(r=>r.state),['pending','pending']);
  const long={kind:'create',path:'big.md',id:sdk.uuidv7(),
    document:'---\nkey: '+('['.repeat(256))+'1'+(']'.repeat(256))+'\n---\n'};
  const [invalid]=frames(binary,f,[submit({...good,ops:[ops[0],long]})]);
  assert.equal(invalid.problem?.reason,'record_frontmatter_limit_exceeded');
  const other=send(binary,f,{ops:[create('other.md')],mutationId:mutationIds[1]});
  assert.equal(other[0].state,'confirmed');
  const [reused]=frames(binary,f,[submit(good)]);
  assert.equal(reused.problem.reason,'mutation_reused');
  for(const op of ops)assert.throws(()=>f.read(op.path),{code:'ENOENT'});
});

test('oversized combined projections still return every decision and ID in order',async t=>{
  const f=fixture(t);
  // Thirteen projections with both body and document exceed the 16 MiB frame.
  const a=create('long.md');
  a.body='x'.repeat(720000);
  send(binary,f,{ops:[a]});
  const ops=Array.from({length:13},(_,i)=>update(a.id,'Change '+i));
  const mutationIds=ops.map(()=>sdk.uuidv7());
  const params={ops,mutationIds,allowPartial:true,include:{body:true,document:true}};
  const [preview]=frames(binary,f,[submit({...params,dryRun:true})]);
  assert.equal(preview.problem?.code,'too_large');
  assert.equal(f.read(a.path),a.body);
  const all=send(binary,f,params);
  assert.deepEqual(all.map(r=>r.mutation),mutationIds);
  assert.ok(all[0].records[0].body.length>=a.body.length);
  assert.equal(all.at(-1).records,undefined);
  assert.ok(all.every(r=>r.state==='confirmed'&&r.status==='applied'));
  const result=await f.open({apply:true});
  for(const id of mutationIds)assert.equal((await result.client.receipt(id)).state,'confirmed');
  assert.equal((await result.client.get(a.id)).frontmatter.title,'Change 12');
  await result.close();
});

if(process.env.MDBASE_DATA_PROBE)for(const recovery of ['native','wasm']){
  test('a process cut during the second capture resumes without repeating the first via '+recovery,async t=>{
    const {LocalFolder}=await import('../../lib/local-folder.mjs');
    for(const [point,count] of [
      ['batch-before-second',1],
      ['batch-second-prepared',1],
      ['batch-second-committing',2],
      ['batch-second-committed',2],
    ]){
      const f=fixture(t);
      const ops=['one.md','two.md','three.md'].map(path=>create(path));
      const mutationIds=ops.map(()=>sdk.uuidv7());
      const params={ops,mutationIds,allowPartial:true};
      const processResult=spawnSync(process.env.MDBASE_DATA_PROBE,[...f.args,'--apply'],{
        input:Buffer.concat([hello([{major:1,minor:3}]),submit(params)]),timeout:20000,
        env:{...process.env,MDBASE_TEST_KILL_AFTER:point},
      });
      assert.equal(processResult.signal,'SIGKILL',point+': '+processResult.stderr);
      if(recovery==='wasm'){
        const other=await LocalFolder.open(f.folder,null,{backend:'wasm'});
        await other.close();
      }
      const restarted=await f.open({apply:true});
      for(const [i,op] of ops.entries()){
        const receipt=restarted.client.receipt(mutationIds[i]);
        if(i<count){
          assert.equal((await receipt).state,'confirmed',point);
          assert.equal((await restarted.client.get(op.id)).path,op.path,point);
        }else{
          await assert.rejects(receipt,{code:'not_found'});
          assert.throws(()=>f.read(op.path),{code:'ENOENT'});
        }
      }
      await restarted.close();
      const replay=send(binary,f,params);
      assert.deepEqual(replay.map(r=>r.mutation),mutationIds);
      assert.ok(replay.every(r=>r.state==='confirmed'&&r.status==='applied'),point);
      for(const op of ops)assert.equal(f.read(op.path),op.body,point);
    }
  });
}
