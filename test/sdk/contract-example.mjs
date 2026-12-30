import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=path=>readFileSync(new URL('../../examples/'+path,import.meta.url),'utf8');
const card='Cards/The Waves.md',contract={id:'demo.reading',version:'1.0.0'};
export const bookFiles=Object.fromEntries(['_contracts/reading.md','_types/book.md',card,'mdbase.yaml']
  .map(path=>[path,read('contracts/'+path)]));

export async function exerciseBook(client){
  const view=await client.getContract({path:card},contract);
  assert.deepEqual(view.fields,{title:'The Waves',finished:false,tags:['fiction']});
  const desc=await client.describe({definitions:true});
  assert.equal(desc.contracts[0].digest,view.contract.digest);
  assert.equal(desc.types[0].implements[0].digest,view.contract.implementationDigest);
  assert.equal(desc.contracts[0].schemas.record_schema.properties.title.type,'string');
  await assert.rejects(()=>client.update(view,{contract,patch:{other:true}}),
    {reason:'data_contract_field_unmapped',details:'/other'});
  const edited=await client.update(view,{contract,patch:{title:'Edited'},unset:['tags']});
  const {frontmatter}= (await edited.confirmed).records[0];
  assert.deepEqual(frontmatter.book,{name:'Edited',edition:1931});
  assert.equal(frontmatter.topics,undefined);
  assert.equal(frontmatter.shelf,'Window');
  await (await client.create({contract,path:'Cards/B.md',frontmatter:{title:'B',finished:true}})).confirmed;
  const orderBy=[{field:'title'}];
  const first=await client.queryContract(contract,{pageSize:1,orderBy});
  assert.equal(first.records[0].implementations[0].fields.title,'B');
  const next=await client.queryContract(contract,{pageSize:1,cursor:first.page.cursor,orderBy});
  assert.equal(next.page.records[0].id,view.id);
  assert.equal(next.records[0].implementations[0].fields.title,'Edited');
  const filtered=await client.queryContract(contract,{where:'finished == false'});
  assert.equal(filtered.records.length,1);
  assert.equal(filtered.records[0].id,view.id);
  await assert.rejects(()=>client.queryContract(contract,{where:'finished',cursor:first.page.cursor,orderBy}),
    {reason:'cursor_stale'});
  await assert.rejects(()=>client.getContract(view.id,{...contract,version:'1.0.1'}),{code:'not_found'});
}
