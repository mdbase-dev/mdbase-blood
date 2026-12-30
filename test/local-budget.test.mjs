import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {Collection} from 'mdbase-blood/local';

const rootConfig="spec_version: '0.3.0'\n";
const mebibyte=1024*1024;
const directory=t=>{
  const root=fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','definition-budget-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const name of ['_types','_contracts'])fs.mkdirSync(join(root,name));
  fs.writeFileSync(join(root,'mdbase.yaml'),rootConfig);
  fs.writeFileSync(join(root,'Note.md'),'first');
  return root;
};
const definition=i=>{
  const name='type'+String(i).padStart(4,'0');
  return [name+'.md','---\nkind: mdbase.type\nname: '+name+'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n'];
};
async function refusal(db,reason) {
  const report=await db.scanReport();
  assert.equal(report.accepted,false,'unexpected acceptance of '+reason);
  assert.equal(report.diagnostics[0]?.code,'resource_ingest_'+reason+'_limit');
  assert.equal(report.diagnostics[0].severity,'error');
}

const localBackends=process.env.MDBASE_TEST_STANDALONE?['standalone']:['native','wasm'];
for(const backend of localBackends) {
  test(backend+' bootstrap rejects 1,025 tracked resources, then validates 1,024 across the operation boundary',async t=>{
    const root=directory(t);
    for(let i=0;i<1024;i++) {
      const [name,doc]=definition(i);
      fs.writeFileSync(join(root,'_types',name),doc);
    }
    fs.writeFileSync(join(root,'unreferenced.json'),'{}');
    const db=await Collection.open(root,{backend});
    t.after(()=>db.close());
    await refusal(db,'inventory');
    assert.deepEqual(await db.types(),[]);
    assert.equal(await db.get('Note.md'),null);
    fs.unlinkSync(join(root,'_types',definition(1023)[0]));
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    assert.equal((await db.types()).length,1023);
    assert.equal((await db.get('Note.md')).body,'first');
    for(let i=0;i<1001;i++)fs.unlinkSync(join(root,'_types',definition(i)[0]));
    await db.rescan();
    await refusal(db,'ops');
    assert.equal((await db.types()).length,1023);
    fs.writeFileSync(join(root,'_types',definition(0)[0]),definition(0)[1]);
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    assert.equal((await db.types()).length,23);
  });
  test(backend+' hosted resources use exact UTF-8 byte budgets and preserve the last accepted view across restarts',async t=>{
    const root=directory(t);
    const asset=n=>join(root,'_types',n+'.bin');
    const db=await Collection.open(root,{backend});
    t.after(()=>db.close());
    const original=await db.get('Note.md');
    const mb='ä'.repeat(mebibyte/2);
    for(let i=0;i<7;i++)fs.writeFileSync(asset(i),mb);
    fs.writeFileSync(asset(7),'x'.repeat(mebibyte-Buffer.byteLength(rootConfig)));
    await db.rescan();
    assert.equal((await db.scanReport()).accepted,true);
    fs.appendFileSync(asset(7),'x');
    fs.writeFileSync(join(root,'Note.md'),'later');
    await db.rescan();
    await refusal(db,'bytes');
    assert.equal((await db.get(original)).body,'first');
    await db.close();
    const next=await Collection.open(root,{backend:backend==='native'?'wasm':'native'});
    t.after(()=>next.close());
    await refusal(next,'bytes');
    assert.equal((await next.get(original)).body,'first');
    fs.appendFileSync(asset(0),'x');
    await next.rescan();
    await refusal(next,'document');
    fs.unlinkSync(asset(0));
    await next.rescan();
    assert.equal((await next.scanReport()).accepted,true);
    assert.equal((await next.get(original)).body,'later');
  });
}
