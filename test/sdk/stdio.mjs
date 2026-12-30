// Uses the same unmodified production SDK tarball as the Editor suite.
import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {openStdioFolder} from '../../lib/stdio.mjs';

const binary=process.env.MDBASE_DATA??resolve(import.meta.dirname,'../../build/mdbase-data');
const root=process.env.MDBASE_TEST_DIR??dirname(binary);
const test=(name,fn)=>nodeTest(name,{timeout:25000},fn);
const include={document:true,body:true,links:true,effective:true,diagnostics:true};
const byPath={path:'a.md'};
const source='---\r\ntitle: One\r\nrank: 8\r\n---\r\nLine 1\r\n';
const link='---\ntitle: Two\nrank: 2\n---\nSee [[a]] and [[a|here]]\n';
const initial={'mdbase.yaml':'spec_version: "0.3.0"\nname: Folder\n','a.md':source,'b.md':link};
function fixture(t,extra={}){
  const temp=mkdtempSync(join(root,'client-'));
  const folder=join(temp,'notes');
  const stateDir=join(temp,'state');
  const write=(name,text)=>{
    const path=join(folder,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
  };
  for(const [name,text] of Object.entries({...initial,...extra}))write(name,text);
  const sessions=[];
  const open=async(options={})=>{
    const host=await openStdioFolder(sdk,folder,{binary,stateDir,...options});
    sessions.push(host);
    return host;
  };
  t.after(async()=>{
    try{for(const host of sessions.reverse())await host.close();}
    finally{rmSync(temp,{recursive:true,force:true});}
  });
  const args=['serve','--stdio','-C',folder,'--state-dir',stateDir];
  return {folder,stateDir,write,read:name=>readFileSync(join(folder,name),'utf8'),open,args};
}

test('negotiates a read-only session and follows a record by UUID across processes',async t=>{
  const f=fixture(t);
  const first=await f.open();
  const c=first.client;
  const id=c.hello.collection;
  assert.deepEqual(c.hello.version,{major:1,minor:3});
  assert.equal(c.hello.status.mode,'local_only');
  assert.equal(c.hello.grant.role,'viewer');
  assert.deepEqual(c.hello.grant.capabilities,['collection.read']);
  const a=await c.get(byPath,{include});
  assert.equal(a.document,source);
  assert.equal(a.revision,sdk.revisionOf(source));
  assert.equal(a.body,'Line 1\r\n');
  assert.deepEqual(a.effective,a.frontmatter);
  assert.deepEqual(a.diagnostics,[]);
  assert.deepEqual(a.state,{state:'confirmed',confirmedSeq:0});
  assert.equal((await c.get(a.id)).path,'a.md');
  assert.equal((await c.get(a.id)).document,undefined);
  assert.equal(await c.find({path:'missing.md'}),null);
  await assert.rejects(()=>f.open(),{code:'unavailable'});
  await first.close();
  const next=await f.open();
  assert.equal(next.client.hello.collection,id);
  assert.deepEqual(await next.client.get(a.id,{include}),a);
});

test('sort, projection and cursor continuation share the exact view and reject stale use',async t=>{
  const f=fixture(t);
  const first=await f.open({timezone:'Australia/Melbourne'});
  const c=first.client;
  const query={limit:1,select:['title'],order_by:[{field:'rank',direction:'asc'}]};
  const a=await c.query(query,{include});
  assert.deepEqual(a.columns,['title']);
  assert.equal(a.records[0].path,'b.md');
  assert.equal(a.records[0].values.title,'Two');
  assert.equal(a.records[0].body,'See [[a]] and [[a|here]]\n');
  assert.equal(a.totalCount,2);
  assert(a.hasMore&&a.cursor);
  const b=await c.query({...query,cursor:a.cursor},{include});
  assert.equal(b.records[0].path,'a.md');
  assert.equal(b.hasMore,false);
  assert.equal(b.cursor,undefined);
  const page=await c.query({where:'rank > 5',select:['rank']});
  assert.equal(page.records.length,1);
  assert.equal(page.records[0].values.rank,8);
  await assert.rejects(()=>c.query({...query,cursor:'invalid'}),{code:'invalid_request',reason:'cursor_invalid'});
  await assert.rejects(()=>c.query({...query,after:{}}),{code:'invalid_request'});
  await first.close();
  const next=await f.open();
  await assert.rejects(()=>next.client.query({...query,cursor:a.cursor}),{code:'invalid_request',reason:'cursor_stale'});
});

test('link resolution and paged backlinks include both occurrences from the source',async t=>{
  const f=fixture(t,{'c.md':'Also [[a]].'});
  const {client:c}=await f.open();
  const a=await c.get(byPath);
  const {resolutions}=await c.resolveLinks('b.md',['[[a]]','[[missing]]','https://example.org']);
  assert.deepEqual(resolutions.map(r=>r.kind),['record','not_found','invalid']);
  assert.equal(resolutions[0].target,a.id);
  const first=await c.backlinks(a,{limit:1,include});
  assert.equal(first.backlinks.length,1);
  assert.equal(first.backlinks[0].record.document,link);
  assert.deepEqual(first.backlinks[0].links.map(l=>l.raw),['[[a]]','[[a|here]]']);
  assert.equal(first.backlinks[0].record.links[0].resolution.target,a.id);
  assert(first.cursor);
  const last=await c.backlinks(a,{limit:1,include,cursor:first.cursor});
  assert.equal(last.backlinks[0].record.path,'c.md');
  assert.equal(last.cursor,undefined);
});

test('multiplexes concurrent requests, non-ASCII data and frames spanning pipe buffers',async t=>{
  const body='🦘Notes with tabs\tand lines.\n'.repeat(10000);
  const doc='---\ntitle: あ\nweight: 1.25\nnested: [true, null, {id: "55"}]\n---\n'+body;
  const {client:c}=await fixture(t,{'本.md':doc}).open();
  const results=await Promise.all(Array.from({length:50},(_,i)=>
    c.get({path:i%10===0?'本.md':i%2?'a.md':'b.md'},{include})));
  for(const [i,row] of results.entries()){
    if(i%10)assert.equal(row.document,i%2?source:link);
    else{
      assert.equal(row.body,body);
      assert.deepEqual(row.frontmatter,{title:'あ',weight:1.25,nested:[true,null,{id:'55'}]});
      assert.equal(row.revision,sdk.revisionOf(doc));
    }
  }
});

function record(frame){
  const data=sdk.encode(frame),wire=Buffer.alloc(data.byteLength+4);
  wire.writeUInt32BE(data.byteLength,0);
  wire.set(data,4);
  return wire;
}
function request(id,method,params=null){
  return record(sdk.wire.clientFrame.enc({kind:'request',id,method,params}));
}
const hello=versions=>request(0,'hello',sdk.wire.helloParams.enc({versions,clientName:'pipes',clientVersion:'1'}));

test('one-byte header fragments, a partial body and concatenated frames preserve IDs and problems',async t=>{
  const f=fixture(t);
  const child=spawn(binary,f.args,{stdio:['pipe','pipe','pipe']});
  const exited=once(child,'close');
  const input=hello([{major:1,minor:2}]);
  const replies=[],reader=new sdk.RecordReader();
  child.stdout.on('data',b=>{for(const part of reader.push(b))replies.push(sdk.wire.clientFrame.dec(sdk.decode(part)));});
  for(const byte of input.subarray(0,7)){
    child.stdin.write(Uint8Array.of(byte));
    await new Promise(resolve=>setTimeout(resolve,3));
  }
  child.stdin.end(Buffer.concat([input.subarray(7),request(112,'bogus'),request(18,'get_status')]));
  assert.equal((await exited)[0],0);
  assert.deepEqual(replies.map(r=>[r.kind,r.id]),[['response',0],['response',112],['response',18]]);
  assert.equal(sdk.wire.helloResult.dec(replies[0].result).version.minor,2);
  assert.equal(replies[1].problem.code,'upgrade_required');
  assert.equal(sdk.wire.syncStatus.dec(replies[2].result).mode,'local_only');
});

test('truncation, oversized declarations and malformed CBOR close the pipe and release the lease',async t=>{
  const f=fixture(t);
  for(const bytes of [[0],[0,0,0,3,1],[1,0,0,1],[0,0,0,0],[0,0,0,1,0xff],[0,0,0,1,0xa0]]){
    const r=spawnSync(binary,f.args,{input:Buffer.from(bytes),timeout:5000});
    assert.equal(r.status,1);
    assert.equal(r.stdout.length,0);
    assert.match(String(r.stderr),/frame|request/);
  }
  for(const args of [f.args.slice(2),[...f.args,'--json'],[...f.args,'--apply','--dry-run']]){
    const r=spawnSync(binary,args[0]==='-C'?['serve',...args]:args,{input:'',timeout:5000});
    assert.equal(r.status,1);
  }
  const {client}=await f.open();
  assert.equal((await client.get(byPath)).frontmatter.title,'One');
});


test('early exit, caller cancellation and type mistakes release their resources',async t=>{
  const f=fixture(t);
  await assert.rejects(()=>f.open({binary:join(f.folder,'not-a-binary')}),{code:'unavailable'});
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(()=>f.open({signal:abort.signal}),{name:'AbortError'});
  await assert.rejects(()=>f.open({apply:'false'}),TypeError);
  const host=await f.open();
  assert.equal((await host.client.getStatus()).mode,'local_only');
  await Promise.all([host.close(),host.close()]);
});

test('refuses unsupported versions and requests before hello without touching the Markdown',t=>{
  const f=fixture(t);
  for(const [input,code] of [[hello([{major:2,minor:0}]),'upgrade_required'],[request(9,'get_status'),'invalid_request']]){
    const other=spawnSync(binary,f.args,{input,timeout:5000});
    assert.equal(other.status,0);
    const frames=new sdk.RecordReader().push(other.stdout);
    assert.equal(frames.length,1);
    const response=sdk.wire.clientFrame.dec(sdk.decode(frames[0]));
    assert.equal(response.problem.code,code);
    assert.equal(f.read('a.md'),source);
  }
});
