// An ordinary submission can be durable when its reply is lost. Its ID is the
// retry key: a repeat reads back the stored receipt and never plans again. As
// in Connect, that holds even for different operations, which are dropped.
//
// MDBASE_SUBMIT_CONTROL checks the tests themselves:
//   lookup  ask for the receipt before repeating, as a caller can do today.
//           Every test should pass.
//   fresh   repeat under a new ID, the mistake an ID exists to prevent.
//           Every test that repeats a request should fail.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {checkout,write,killCheckout} from './standalone-checkout.mjs';
import {loadEngine} from '../lib/node.mjs';
import {revisionOf} from '../lib/replica-assets.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplicaLog} from 'mdbase-blood/replica-store';

const control=process.env.MDBASE_SUBMIT_CONTROL??'';
assert.ok(['','lookup','fresh'].includes(control),'Unknown MDBASE_SUBMIT_CONTROL '+control);
const engine=await loadEngine('wasm');
const id='draft';
const plain=value=>JSON.parse(JSON.stringify(value));
const read=(root,path)=>fs.readFileSync(join(root,path),'utf8');
const put=(root,path,text)=>fs.writeFileSync(join(root,path),text);

// Every call opens the folder afresh, so each one is also a restart.
async function node(root,use){
  const folder=ReplicaFolder.open(engine,root);
  try{return await use(folder);}finally{folder.close();}
}
const hosts={
  standalone:{
    submit:async(root,key,ops,options)=>write(root,'submit',{id:key,mutation:{ops,...options}}).receipt,
    // Reading a receipt never writes, so an interrupted folder refuses it.
    receipt:async(root,key)=>{
      write(root,'recover');
      return checkout(root,'receipt',{id:key}).receipt;
    },
    sync:async(ctx,root)=>write(root,'sync',{log:ctx.log}),
    accept:async(root,ids)=>write(root,'accept',{ids}),
    kill:(root,cut,request)=>killCheckout(root,cut,request?'submit':'save',request),
    capture:async root=>write(root,'capture').captured,
  },
  wasm:{
    submit:(root,key,ops,options)=>node(root,folder=>folder.submit(key,ops,options)),
    receipt:(root,key)=>node(root,folder=>folder.receipt(key)),
    sync:(ctx,root)=>node(root,async folder=>{
      const log=StoredReplicaLog.open(engine,ctx.log);
      try{return await folder.sync(log);}finally{log.close();}
    }),
    accept:(root,ids)=>node(root,folder=>folder.acceptRemote(ids)),
    capture:root=>node(root,folder=>folder.capture()),
    kill(root,cut,request){
      const action=request?['submit',JSON.stringify(request)]:['save'];
      const child=spawnSync(process.execPath,['--no-warnings','test/journal-child.mjs',root,cut,'replica','wasm',...action],
        {encoding:'utf8',timeout:60000});
      assert.ifError(child.error);
      assert.equal(child.signal,'SIGKILL',cut+' '+child.stderr+child.stdout);
    },
  },
};
async function repeat(name,root,key,ops,options){
  const host=hosts[name];
  if(control==='fresh')return host.submit(root,randomUUID(),ops,options);
  if(control==='lookup'){
    const known=await host.receipt(root,key);
    if(known)return known;
  }
  return host.submit(root,key,ops,options);
}

// Two devices share a log. All the submissions under test come from desk.
function pair(t,initial='Alpha\n'){
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','submit-retry-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const a=join(home,'camp'),b=join(home,'desk'),log=join(home,'history.db');
  fs.mkdirSync(a);
  put(a,'A.md',initial);put(a,'D.md','Delta\n');
  write(a,'init',{device:'camp',collection:'Hike'});
  write(a,'sync',{log,create:true});
  write(b,'join',{device:'desk',log});
  const {ids}=checkout(b,'view').visible;
  const at=path=>Object.keys(ids).find(key=>ids[key]===path);
  return {a,b,log,alpha:at('A.md'),delta:at('D.md')};
}
const create=(key,path,document)=>({op:'create',id:key,path,document});
// The base revision makes the engine keep the base text with the request.
const request=ctx=>[create('new','New.md','New\n'),
  {op:'update',id:ctx.alpha,body:'Edited\n',body_base:revisionOf('Alpha\n')}];
// Hosts and callers generate a clock and seed per attempt, and may spell out
// a default. None of that makes a retry another request.
const first={clock_ms:1798700000000,seed:'11'.repeat(32)};
const spellings=ops=>[
  ['exact',ops,first],
  ['new clock and seed',ops,{clock_ms:1798700009999,seed:'22'.repeat(32)}],
  ['no clock or seed',ops,{}],
  ['explicit defaults',ops,{...first,source:'api',conflict_mode:'record',validation:'error'}],
  ['other key order',ops.map(op=>Object.fromEntries(Object.entries(op).reverse())),first],
];
const others=ctx=>[
  ['another record',[create('other','Other.md','Other\n')]],
  ['another text',[{op:'update',id:ctx.alpha,body:'Something else\n'}]],
  ['a deletion',[{op:'delete',id:ctx.alpha}]],
];

function tree(root){
  const names=fs.readdirSync(root).filter(name=>name.endsWith('.md')).sort();
  return Object.fromEntries(names.map(name=>[name,read(root,name)]));
}
function logHead(ctx){
  const log=StoredReplicaLog.open(engine,ctx.log);
  try{return plain(log.head);}finally{log.close();}
}
const view=root=>node(root,folder=>plain(folder.view()));
const evidence=async ctx=>({files:tree(ctx.b),view:await view(ctx.b),log:logHead(ctx)});

// A repeat returns the stored decision and leaves no trace on either host.
async function repeats(ctx,requests,state,label){
  const saved=await evidence(ctx);
  assert.equal(saved.view.receipts[id]?.state,state,label);
  for(const name of Object.keys(hosts)){
    for(const [kind,ops,options] of requests){
      const title=[label,name,kind].join(', ');
      let receipt;
      try{receipt=await repeat(name,ctx.b,id,ops,options);}
      catch(error){assert.fail(title+' was refused: '+(error.code??error.stack));}
      assert.deepEqual(plain(receipt),saved.view.receipts[id],title);
      assert.deepEqual(await evidence(ctx),saved,title);
    }
  }
}

for(const [near,far] of [['standalone','wasm'],['wasm','standalone']]){
  test('guard: '+near+' submission is repeatable while pending, confirmed and superseded',async t=>{
    const ctx=pair(t),ops=request(ctx),all=[...spellings(ops),...others(ctx)];
    assert.equal((await hosts[near].submit(ctx.b,id,ops,first)).state,'pending');
    await repeats(ctx,all,'pending','queued');
    await hosts[far].sync(ctx,ctx.b);
    await repeats(ctx,all,'confirmed','exchanged');
    await hosts[near].sync(ctx,ctx.a);
    put(ctx.a,'A.md','Later\n');
    await hosts[near].sync(ctx,ctx.a);
    await hosts[far].sync(ctx,ctx.b);
    await repeats(ctx,all,'confirmed','superseded');
    assert.deepEqual(tree(ctx.b),{'A.md':'Later\n','D.md':'Delta\n','New.md':'New\n'});
    assert.equal(logHead(ctx).seq,2);
  });

  // Without this, dropping the other requests above could mean that they
  // never had an effect to begin with.
  test('guard: '+near+' other operations do apply under their own ID',async t=>{
    const ctx=pair(t);
    await hosts[near].submit(ctx.b,id,request(ctx),first);
    for(const [label,ops] of others(ctx)){
      const before=tree(ctx.b);
      assert.equal((await hosts[far].submit(ctx.b,label,ops)).state,'pending',label);
      assert.notDeepEqual(tree(ctx.b),before,label);
    }
  });

  test('guard: '+near+' a refusal keeps its ID and a correction needs a fresh one',async t=>{
    const ctx=pair(t),taken=[create('new','A.md','Mine\n')],fixed=[create('new','Free.md','Mine\n')];
    assert.equal((await hosts[near].submit(ctx.b,id,taken,first)).state,'rejected');
    await repeats(ctx,[...spellings(taken),['corrected',fixed]],'rejected','refused');
    assert.equal((await hosts[far].submit(ctx.b,'corrected',fixed)).state,'pending');
    assert.equal(read(ctx.b,'Free.md'),'Mine\n');
  });

  // A retry must leave later outside work untouched and unqueued. The
  // edit belongs to its own request and the dropped operations never win.
  test('guard: '+near+' repeat never overwrites or adopts an outside edit',async t=>{
    const ctx=pair(t),{b}=ctx,ops=request(ctx);
    await hosts[near].submit(b,id,ops,first);
    const [,rewrite]=others(ctx);
    for(const [i,[label,list,options]] of [spellings(ops)[1],rewrite].entries()){
      const text='Outside '+i+'\n';
      put(b,'A.md',text);
      assert.deepEqual(plain(await repeat(far,b,id,list,options)),{mutation:id,state:'pending'},label);
      assert.equal(read(b,'A.md'),text,label);
      const now=await view(b);
      assert.deepEqual(now.dirty,['A.md'],label);
      assert.equal(now.pending,1,label);
    }
    await hosts[far].sync(ctx,b);
    await hosts[near].sync(ctx,ctx.a);
    assert.deepEqual(tree(ctx.a),{'A.md':'Outside 1\n','D.md':'Delta\n','New.md':'New\n'});
    assert.deepEqual((await view(b)).conflicts,[]);
  });

  test('guard: '+near+' submission survives a lost reply exactly once',{timeout:120000},async t=>{
    for(const cut of ['submitted','projecting','committed']){
      const ctx=pair(t),{a,b}=ctx;
      const ops=[{op:'rename',id:ctx.alpha,from:'A.md',to:'C.md',update_refs:true},{op:'delete',id:ctx.delta}];
      hosts[near].kill(b,cut);
      // The retry itself is the first thing to run after the crash.
      const receipt=await repeat(far,b,'rename',ops,{clock_ms:1798700009999});
      assert.deepEqual(plain(receipt),{mutation:'rename',state:'pending'},cut);
      assert.deepEqual(tree(b),{'C.md':'Alpha\n'},cut);
      await hosts[near].sync(ctx,b);
      await hosts[far].sync(ctx,a);
      assert.equal(logHead(ctx).seq,1,cut);
      assert.deepEqual(tree(a),tree(b),cut);
    }
  });

  test('guard: '+near+' cannot use an ID that another device confirmed',async t=>{
    const ctx=pair(t),ops=request(ctx);
    await hosts[near].submit(ctx.a,id,ops,first);
    await hosts[far].sync(ctx,ctx.a);
    await hosts[near].sync(ctx,ctx.b);
    const saved=await evidence(ctx);
    await assert.rejects(async()=>hosts[near].submit(ctx.b,id,ops,first),{code:'mutation_collision'});
    assert.deepEqual(await evidence(ctx),saved);
  });

  test(near+' repeats a durable submit even if the version guard has since advanced',async t=>{
    const ctx=pair(t),ops=request(ctx);
    const version=checkout(ctx.b,'view').version;
    const saved=await hosts[near].submit(ctx.b,id,ops,first);
    assert.throws(()=>write(ctx.b,'submit',{id:'fresh',mutation:{ops},if_version:version}),{code:'concurrent_modification'});
    const next=write(ctx.b,'submit',{id,mutation:{ops},if_version:version});
    assert.deepEqual(plain(next.receipt),plain(saved));
    assert.equal(next.replayed,true);
    assert.deepEqual(next.written,[]);
  });

  for(const action of ['capture','retry']){
    test(near+' keeps an editor save visible after a crash before projection, then '+action,async t=>{
      const ctx=pair(t),{b,alpha}=ctx;
      const ops=[{op:'update',id:alpha,body:'Earlier save\n'}];
      hosts[near].kill(b,'submitted',{id,mutation:{ops,...first}});
      assert.equal(read(b,'A.md'),'Alpha\n');
      put(b,'A.md','New outside version\n');
      if(action==='retry'){
        assert.equal((await repeat(far,b,id,ops,first)).state,'pending');
        assert.equal(read(b,'A.md'),'New outside version\n');
        assert.deepEqual((await view(b)).dirty,['A.md']);
      }
      const receipt=await hosts[far].capture(b);
      assert.equal(read(b,'A.md'),'New outside version\n');
      assert.equal(receipt.state,'rejected');
      const waiting=await view(b);
      assert.equal(waiting.pending,1);
      assert.equal(waiting.held.length,1);
      assert.equal(waiting.dirty.length,0);
      assert.equal(waiting.reviewable,true);
      const [row]=waiting.record_holds;
      assert.equal(row.mine,'New outside version\n');
      assert.equal(row.theirs,'Earlier save\n');
      await hosts[near].sync(ctx,b);
      assert.equal(read(b,'A.md'),row.mine);
      const current=(await view(b)).record_holds[0];
      assert.equal(current.mine,row.mine);
      assert.equal(current.theirs,row.theirs);
      const chosen=write(b,'resolve',{id:'reviewed',choices:[{id:current.id,revision:current.revision,how:'keep_mine'}]});
      assert.equal(chosen.receipt.state,'pending');
      await hosts[far].sync(ctx,b);
      await hosts[near].sync(ctx,ctx.a);
      assert.deepEqual(tree(ctx.a),tree(b));
      assert.equal(read(b,'A.md'),row.mine);
      assert.equal(logHead(ctx).seq,2);
    });
  }

  test(near+' merges a disjoint editor save across a crash before projection',async t=>{
    const ctx=pair(t,'first\nmiddle\nlast\n'),{b,alpha}=ctx;
    const ops=[{op:'update',id:alpha,body:'Earlier save\nmiddle\nlast\n'}];
    hosts[near].kill(b,'submitted',{id,mutation:{ops,...first}});
    put(b,'A.md','first\nmiddle\nNew outside version\n');
    const receipt=await hosts[far].capture(b);
    assert.equal(receipt.state,'pending');
    assert.equal(read(b,'A.md'),'Earlier save\nmiddle\nNew outside version\n');
    assert.deepEqual((await view(b)).held,[]);
    await hosts[near].sync(ctx,b);
    await hosts[far].sync(ctx,ctx.a);
    assert.deepEqual(tree(ctx.a),tree(b));
    assert.equal(logHead(ctx).seq,2);
    assert.deepEqual((await view(b)).conflicts,[]);
  });

  // Exchange can refuse the request before the caller gets to ask again.
  // Its own hold must not hide the outcome behind checkout_held, which
  // reads as if the request had never been taken.
  test(near+' repeat finds its refusal while the draft is held',async t=>{
    const ctx=pair(t),{a,b}=ctx,ops=[create('mine','Claim.md','Mine\n')];
    await hosts[near].submit(a,'winner',[create('theirs','Claim.md','Theirs\n')]);
    await hosts[near].sync(ctx,a);
    await hosts[near].submit(b,id,ops,first);
    assert.equal((await hosts[far].sync(ctx,b)).held.length,1);
    await assert.rejects(async()=>hosts[near].submit(b,'unrelated',[create('x','X.md','X\n')]),{code:'checkout_held'});
    await repeats(ctx,[...spellings(ops),...others(ctx)],'rejected','held');
    assert.equal(read(b,'Claim.md'),'Mine\n');
    await hosts[near].accept(b,[id]);
    await repeats(ctx,spellings(ops),'rejected','accepted');
    assert.equal(read(b,'Claim.md'),'Theirs\n');
  });
}
