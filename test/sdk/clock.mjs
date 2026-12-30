import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {readFileSync,rmSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {binary,folderFixture} from './stdio-fixture.mjs';

const schema=readFileSync(new URL('../../examples/tasks/_types/task.md',import.meta.url),'utf8');

async function sample(t,host) {
  const f=folderFixture(t,{
    'mdbase.yaml':'spec_version: "0.3.0"\nname: Clock\n',
    '_types/task.md':schema,
    'a.md':'---\ntype: task\ntitle: One\nstatus: open\n---\n',
  });
  const file=resolve(f.folder,'../fixture-date');
  const start=Date.now()+7*86400000;
  const fake=ms=>writeFileSync(file,String(start+ms));
  const real=()=>rmSync(file,{force:true});
  const open=async()=>{
    const prior=process.env.MDBASE_TEST_RUNTIME;
    process.env.MDBASE_TEST_RUNTIME=resolve(host);
    try{return await f.open({binary:join(import.meta.dirname,'clock-host'),apply:true})}
    finally{
      if(prior===undefined)delete process.env.MDBASE_TEST_RUNTIME;
      else process.env.MDBASE_TEST_RUNTIME=prior;
    }
  };
  const first=await open();
  const c=first.client;
  const {id}=await c.get({path:'a.md'});
  const history=[];
  const put=async(client,title,opts={})=>{
    const write=await client.submit([{kind:'update',id,patch:new Map([['title',title]])}],opts);
    const {records}=opts.dryRun ? write.receipt : await write.confirmed;
    const at=Date.parse(records[0].frontmatter.modified);
    assert(Number.isFinite(at),JSON.stringify(records[0].frontmatter));
    history.push(at-start);
    return write;
  };
  fake(0);
  const one=await put(c,'First');
  await put(c,'Second');
  fake(-1000);
  await put(c,'Preview',{dryRun:true});
  await put(c,'Third');
  assert.equal((await c.receipt(one.receipt.mutation)).state,'confirmed');
  const replay=await c.submit([{kind:'update',id,patch:new Map([['title','First']])}],
    {mutationId:one.receipt.mutation});
  assert.equal(replay.receipt.state,'confirmed');
  await put(c,'After replay');
  real();
  await first.close();
  const second=await open();
  fake(-500);
  await put(second.client,'Restart');
  const refusal=await second.client.submit([{kind:'update',id,patch:new Map([['status','invalid']])}]);
  assert.equal(refusal.receipt.state,'rejected');
  await put(second.client,'After rejection');
  fake(4000);
  await put(second.client,'Later');
  real();
  await second.close();
  return history;
}

test('the lifecycle clock advances under repeated and earlier wall times and survives restart',async t=>{
  const expected=[0,1,2,3,4,5,7,4000];
  const actual=await sample(t,binary);
  assert.deepEqual(actual,expected);
  if(process.env.MDBASE_REFERENCE_STDIO){
    assert.deepEqual(await sample(t,process.env.MDBASE_REFERENCE_STDIO),actual);
  }
});

test('the durable floor skips previews and rejections, and a damaged counter stops new writes',async t=>{
  const f=folderFixture(t,{
    'mdbase.yaml':'spec_version: "0.3.0"\nname: Clock\n',
    '_types/task.md':schema,
    'a.md':'---\ntype: task\ntitle: One\nstatus: open\n---\n',
  });
  const session=await f.open({apply:true});
  const c=session.client;
  const {id}=await c.get({path:'a.md'});
  const edit=title=>[{kind:'update',id,patch:new Map([['title',title]])}];
  const {records}=await (await c.submit(edit('Saved'))).confirmed;
  const captured=Date.parse(records[0].frontmatter.modified);
  const preview=await c.submit(edit('Preview'),{dryRun:true});
  assert.equal(preview.receipt.state,'pending');
  assert(Date.parse(preview.receipt.records[0].frontmatter.modified)>captured);
  const bad=await c.submit([{kind:'update',id,patch:new Map([['status','invalid']])}]);
  assert.equal(bad.receipt.state,'rejected');
  await session.close();
  const original=f.read('a.md');
  const db=new DatabaseSync(join(f.folder,'.mdbase','blood','blood-v1.sqlite'));
  try{
    assert.equal(db.prepare('SELECT captured FROM client_clock WHERE slot=1').get().captured,captured);
    db.exec('UPDATE client_clock SET captured=-1');
  }finally{db.close()}
  await assert.rejects(f.open({apply:true}));
  assert.equal(f.read('a.md'),original);
});
