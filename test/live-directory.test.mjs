import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const hosts={standalone:[binary],node:[process.execPath,'bin/mdbase-blood.mjs']};
const config='spec_version: "0.3.0"\n';
const text='---\nname: Blue\n---\nFirst\nSecond\nThird\n';
const temporary=t=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','live-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
};
function watch(t,[exe,...argv],root,args,count) {
  const child=spawn(exe,[...argv,'-C',root,'watch',...args,'--interval','60','--count',String(count)]);
  const exit=once(child,'close');
  const out=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const err=createInterface({input:child.stderr})[Symbol.asyncIterator]();
  const errors=[];
  child.stderr.setEncoding('utf8').on('data',text=>errors.push(text));
  t.after(async()=>{
    if (child.exitCode===null && !child.signalCode) child.kill();
    await exit;
  });
  return {
    async next(){
      const line=await out.next();
      assert.equal(line.done,false,errors.join(''));
      return JSON.parse(line.value);
    },
    async diagnostic(pattern){
      for(;;) {
        const line=await err.next();
        assert.equal(line.done,false,errors.join(''));
        if(pattern.test(line.value)) return;
      }
    },
    async done(){
      assert.deepEqual(await exit,[0,null]);
      assert.equal((await out.next()).done,true);
      return errors.join('');
    }
  };
}

for (const [backend,host] of Object.entries(hosts)) {
  test(backend+' streams a paged saved view, preserves failed-view events and resumes',{timeout:30000}, async t=>{
    const root=temporary(t);
    cpSync('examples/bases',root,{recursive:true});
    const path='Views/Estimates.base';
    const name=join(root,path), original=readFileSync(name,'utf8');
    const task=join(root,'Tasks/travel.md');
    const now='2026-12-29T04:00:00Z';
    const live=watch(t,host,root,['base',path,'0','--limit','1','--clock',now,
      '--property-types','{"due":"date"}','--row-properties','title,hours'],3);
    const first=await live.next();
    assert.equal(first.kind,'ready');
    assert.equal(first.version,1);
    assert.equal(first.base.now_ms,Date.parse(now));
    assert.equal(first.base.matched,3);
    assert.equal(first.base.rows.length,1);
    assert.equal(first.base.rows[0].path,'Tasks/travel.md');
    assert.equal(first.base.summaries.hours,4);
    assert.equal(first.base.row_properties[0].properties.hours,.5);
    writeFileSync(task,readFileSync(task,'utf8').replace('hours: 0.5','hours: 1.5'));
    const changed=await live.next();
    assert.equal(changed.version,2);
    assert.deepEqual(changed.events[0].changed_fields,['hours']);
    assert.equal(changed.base.summaries.hours,5);
    assert.equal(changed.base.row_properties[0].properties.hours,1.5);
    writeFileSync(name,'views: []\n');
    const failed=await live.next();
    assert.equal(failed.version,3);
    assert.equal(failed.events[0].path,path);
    assert.ok(failed.base_error);
    assert.ok(!('base' in failed));
    writeFileSync(name,original);
    const recovered=await live.next();
    assert.equal(recovered.version,4);
    assert.deepEqual(recovered.base,changed.base);
    assert.equal(await live.done(),'');
  });

  test(backend+' refuses writes, invalid flags and unbounded timer arguments before watching',t=>{
    const root=temporary(t);
    writeFileSync(join(root,'a.md'),text);
    for(const bad of [['query','--apply'],['delete','a.md'],['--where','true'],['base'],
      ['--interval','0'],['--interval','2147483648'],['query','--count','-1'],['--count','0']]){
      const call=spawnSync(host[0],[...host.slice(1),'-C',root,'watch',...bad],{timeout:4000,encoding:'utf8'});
      assert.ifError(call.error);
      assert.ok(call.status>0,bad.join(' '));
      assert.equal(call.stdout,'');
      assert.match(call.stderr,/mdbase-blood/i);
    }
    assert.equal(readFileSync(join(root,'a.md'),'utf8'),text);
  });
}

test('standalone retries refused scans, coalesces diagnostics and pairs a move across polls',{timeout:30000},async t=>{
  const root=temporary(t);
  const name=join(root,'a.md'),setup=join(root,'mdbase.yaml');
  const transaction=join(root,'.mdbase-blood-txn');
  writeFileSync(name,text);
  writeFileSync(setup,config);
  const live=watch(t,hosts.standalone,root,[],2);
  assert.equal((await live.next()).version,1);
  mkdirSync(transaction);
  await live.diagnostic(/interrupted transaction/);
  writeFileSync(name,text.replace('Blue','Yellow'));
  writeFileSync(setup,'spec_version: 1\n');
  await wait(155);
  rmSync(transaction,{recursive:true});
  await live.diagnostic(/Observation rejected/);
  await wait(160);
  writeFileSync(name,text.replace('Blue','Green'));
  writeFileSync(setup,config);
  const accepted=await live.next();
  assert.equal(accepted.version,2);
  assert.deepEqual(accepted.events.map(e=>[e.kind,e.frontmatter.name]),[['record_modified','Green']]);
  const at=performance.now();
  renameSync(name,join(root,'.saving'));
  await wait(180);
  const dest=join(root,'b.md');
  renameSync(join(root,'.saving'),dest);
  writeFileSync(dest,text.replace('Blue','Green')+'Fourth\n');
  const moved=await live.next();
  assert.ok(performance.now()-at>=4990);
  assert.equal(moved.version,3);
  assert.deepEqual(moved.events.map(e=>e.kind),['record_renamed','record_modified']);
  assert.equal(moved.events[0].previous_path,'a.md');
  assert.equal(moved.events[1].path,'b.md');
  assert.deepEqual(moved.events[1].changed_fields,[]);
  assert.equal(new Set([...accepted.events,...moved.events].map(e=>e.id)).size,3);
  assert.ok(moved.events.every(e=>Number.isFinite(Date.parse(e.observed_at))));
  const errors=await live.done();
  assert.equal(errors.match(/interrupted transaction/g)?.length,1);
  assert.equal(errors.match(/Observation rejected/g)?.length,1);
});
