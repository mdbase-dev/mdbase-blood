// A resolution can be durable when its reply is lost. The caller then only
// has its original request, so repeating it must find that decision from
// either host. It must never decide again, and a different request must not
// borrow the ID. Titles starting with "guard" describe refusals that a retry
// feature has to leave alone.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import * as fs from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {checkout,write,killCheckout} from './standalone-checkout.mjs';
import {loadEngine} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {SQLiteFileStore,StoredReplicaLog} from 'mdbase-blood/replica-store';

const engine=await loadEngine('wasm');
const source='Start.md',photo='Maps/Earth.jpg';
const before=Buffer.from([0,255,128,17,13,10]);
const newer=Buffer.from([65,1,0,7,253]);
const latest=Buffer.from([65,2,0,9]);
const draft=Buffer.from([132,255,0,115,0,129,4]);
const theirNote='Their note\n',draftNote='A local draft\n',merged='Both notes\n';
// The interrupted Node child always resolves with this ID.
const id='choice';
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const plain=value=>JSON.parse(JSON.stringify(value));
const read=(root,path)=>fs.readFileSync(join(root,path));
const put=(root,path,value)=>{
  fs.mkdirSync(dirname(join(root,path)),{recursive:true});
  fs.writeFileSync(join(root,path),value);
};
const marker=root=>JSON.parse(read(root,'.mdbase/blood-replica/checkout.json')).payload;

// Every call opens the folder afresh, so each one is also a restart.
async function node(root,use){
  const folder=ReplicaFolder.open(engine,root);
  try{return await use(folder);}finally{folder.close();}
}
const hosts={
  standalone:{
    sync:async(ctx,root)=>write(root,'sync',ctx.options),
    view:async root=>checkout(root,'view'),
    resolve:async(root,key,choices)=>write(root,'resolve',{id:key,choices}),
    accept:async(root,ids)=>write(root,'accept',{ids}),
    submit:async(root,key,op)=>write(root,'submit',{id:key,mutation:{ops:[op]}}),
    kill:(root,cut,choices)=>killCheckout(root,cut,'resolve',{id,choices}),
  },
  wasm:{
    sync:(ctx,root)=>node(root,async folder=>{
      const log=StoredReplicaLog.open(engine,ctx.options.log);
      try{
        const sharedFiles=new SQLiteFileStore(ctx.options.shared_files);
        try{return await folder.sync(log,{sharedFiles});}finally{sharedFiles.close();}
      }finally{log.close();}
    }),
    view:root=>node(root,folder=>folder.view()),
    resolve:(root,key,choices)=>node(root,folder=>folder.resolveHolds(key,choices)),
    accept:(root,ids)=>node(root,folder=>folder.acceptRemote(ids)),
    submit:(root,key,op)=>node(root,folder=>folder.submit(key,op)),
    kill(root,cut,choices){
      const child=spawnSync(process.execPath,['--no-warnings','test/journal-child.mjs',root,cut,'replica','wasm','review',
        JSON.stringify(choices)],{encoding:'utf8',timeout:60000});
      assert.ifError(child.error);
      assert.equal(child.signal,'SIGKILL',cut+' '+child.stderr+child.stdout);
    },
  },
};

// Two devices changed the same note and photo. The second one's request was
// refused and both of its drafts are held.
async function conflict(t){
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','resolve-retry-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const a=join(home,'camp'),b=join(home,'desk');
  const ctx={a,b,options:{log:join(home,'history.db'),shared_files:join(home,'history.files')}};
  put(a,source,'Start\n');put(a,photo,before);
  write(a,'init',{device:'camp',collection:'Hike',attachments:true});
  write(a,'sync',{...ctx.options,create:true});
  write(b,'join',{device:'desk',attachments:true,...ctx.options});
  put(b,source,draftNote);put(b,photo,draft);
  write(b,'capture');
  put(a,source,theirNote);put(a,photo,newer);
  write(a,'sync',ctx.options);
  write(b,'sync',ctx.options);
  const view=checkout(b,'view');
  assert.equal(view.reviewable,true);
  assert.deepEqual([view.record_holds.length,view.file_holds.length,view.held.length],[1,1,1]);
  return Object.assign(ctx,{note:view.record_holds[0],file:view.file_holds[0],lost:view.held[0].mutation});
}
const pick=({id:row,revision},how,text)=>({id:row,revision,how,...(text===undefined?{}:{text})});
const edited=ctx=>[pick(ctx.note,'use',merged),pick(ctx.file,'keep_both')];
const theirs=ctx=>[pick(ctx.note,'take_theirs'),pick(ctx.file,'take_theirs')];
const mine=ctx=>[pick(ctx.note,'keep_mine'),pick(ctx.file,'keep_mine')];

function sharedRevisions(ctx){
  const db=new DatabaseSync(ctx.options.shared_files,{readOnly:true});
  try{return db.prepare('SELECT revision FROM mdb_file_bytes ORDER BY revision').all().map(row=>row.revision);}
  finally{db.close();}
}
function logHead(ctx){
  const log=StoredReplicaLog.open(engine,ctx.options.log);
  try{return plain(log.head);}finally{log.close();}
}
function tree(root,at=''){
  const out={};
  for(const entry of fs.readdirSync(join(root,at),{withFileTypes:true})){
    const path=at?at+'/'+entry.name:entry.name;
    // A kill before publication abandons a private staging directory.
    if(path==='.mdbase'||path.startsWith('.mdbase-blood-preparing-'))continue;
    if(entry.isDirectory())Object.assign(out,tree(root,path));
    else out[path]=digest(read(root,path));
  }
  return out;
}
// Everything a second decision could disturb, on this device or beyond it.
async function evidence(ctx){
  const {accepted,capturing,writing}=marker(ctx.b);
  return plain({files:tree(ctx.b),view:await hosts.wasm.view(ctx.b),accepted,capturing,writing,
    log:logHead(ctx),shared:sharedRevisions(ctx)});
}
async function repeats(ctx,choices,state,label){
  const saved=await evidence(ctx);
  assert.equal(saved.view.receipts[id]?.state,state,label);
  for(const name of ['standalone','wasm']){
    for(const list of [choices,choices.toReversed()]){
      let reply;
      try{reply=await hosts[name].resolve(ctx.b,id,list);}
      catch(error){assert.fail([label,name,'refused an identical retry:',error.code??error.stack].join(' '));}
      assert.deepEqual(reply.receipt&&plain(reply.receipt),saved.view.receipts[id],label+' '+name);
      assert.deepEqual(await evidence(ctx),saved,label+' '+name);
    }
  }
}
async function refused(ctx,code,attempt,label){
  const saved=await evidence(ctx);
  for(const name of ['standalone','wasm']){
    let got='accepted';
    try{await attempt(hosts[name]);}catch(error){
      if(error.code===undefined)throw error;
      got=error.code;
    }
    assert.equal(got,code,name+' '+label);
    assert.deepEqual(await evidence(ctx),saved,name+' '+label);
  }
}

for(const [near,far] of [['standalone','wasm'],['wasm','standalone']]){
  test(near+' edit resolution is repeatable on both hosts before and after exchange',async t=>{
    const ctx=await conflict(t),{a,b}=ctx,choices=edited(ctx);
    const initial=checkout(b,'view').version;
    const first=await hosts[near].resolve(b,id,choices);
    assert.throws(()=>write(b,'resolve',{id:'another',choices,if_version:initial}),{code:'concurrent_modification'});
    const replayed=write(b,'resolve',{id,choices,if_version:initial});
    assert.equal(replayed.replayed,true);
    assert.deepEqual(plain(replayed.receipt),plain(first.receipt));
    assert.throws(()=>write(b,'resolve',{id,choices:[],if_version:initial}),{code:'mutation_reused'});
    assert.equal(first.receipt.state,'pending');
    await repeats(ctx,choices,'pending','queued');
    assert.equal(sharedRevisions(ctx).includes(digest(draft)),false);
    await hosts[far].sync(ctx,b);
    await repeats(ctx,choices,'confirmed','exchanged');
    // Later work must not make the old request look new again.
    put(a,photo,latest);
    await hosts[near].sync(ctx,a);
    await hosts[far].sync(ctx,b);
    await repeats(ctx,choices,'confirmed','superseded');
    assert.deepEqual(tree(a),tree(b));
    assert.equal(String(read(b,source)),merged);
    assert.deepEqual(read(b,photo),latest);
    const copies=Object.keys(tree(b)).filter(path=>![source,photo].includes(path));
    assert.equal(copies.length,1);
    assert.deepEqual(read(b,copies[0]),draft);
  });

  test(near+' take_theirs resolution is repeatable without a mutation or an upload',async t=>{
    const ctx=await conflict(t),{b}=ctx,choices=theirs(ctx);
    const first=await hosts[near].resolve(b,id,choices);
    assert.equal(first.receipt,undefined);
    const head=logHead(ctx);
    await repeats(ctx,choices,undefined,'accepted');
    await hosts[far].sync(ctx,b);
    await repeats(ctx,choices,undefined,'exchanged');
    assert.deepEqual(logHead(ctx),head);
    assert.equal(sharedRevisions(ctx).includes(digest(draft)),false);
    assert.equal(String(read(b,source)),theirNote);
    assert.deepEqual(read(b,photo),newer);
  });

  for(const [kind,plan] of [['edit',edited],['take_theirs',theirs]]){
    test(near+' '+kind+' resolution ID refuses any other decision',async t=>{
      const ctx=await conflict(t),{b}=ctx,[note,file]=plan(ctx);
      await hosts[near].resolve(b,id,[note,file]);
      const others=[
        ['another action',[note,{...file,how:'keep_mine'}]],
        ['another text',[{...note,how:'use',text:'Not that\n'},file]],
        ['another revision',[note,{...file,revision:digest('stale')}]],
        ['another hold',[{...note,id:'0'.repeat(64)},file]],
        ['a missing hold',[note]],
        ['a repeated hold',[note,note]],
        ['an empty list',[]],
      ];
      for(const when of ['before','after']){
        for(const [label,choices] of others)
          await refused(ctx,'mutation_reused',host=>host.resolve(b,id,choices),label+' '+when+' exchange');
        await hosts[far].sync(ctx,b);
      }
    });

    // The first marker without a capture is the one that retires the holds.
    const cuts=kind==='edit'?['capturing','submitted','checkpoint','projecting','committed']:['checkpoint','projecting','committed'];
    test(near+' '+kind+' resolution survives a lost reply at each durable step',{timeout:120000},async t=>{
      for(const cut of cuts){
        const ctx=await conflict(t),{a,b}=ctx,choices=plan(ctx);
        hosts[near].kill(b,cut,choices);
        // No explicit recovery. The retry itself is the first thing to run.
        let reply;
        try{reply=await hosts[far].resolve(b,id,choices);}
        catch(error){assert.fail(cut+' '+far+' refused the first retry: '+(error.code??error.stack));}
        assert.equal(reply.receipt?.state,kind==='edit'?'pending':undefined,cut);
        await repeats(ctx,choices,kind==='edit'?'pending':undefined,cut);
        await hosts[near].sync(ctx,b);
        await hosts[far].sync(ctx,a);
        assert.equal(logHead(ctx).seq,kind==='edit'?2:1,cut);
        assert.deepEqual(tree(a),tree(b),cut);
      }
    });
  }

  test(near+' retry reports a refused replacement and leaves its drafts held',async t=>{
    const ctx=await conflict(t),{a,b}=ctx,choices=mine(ctx);
    await hosts[near].resolve(b,id,choices);
    put(a,photo,latest);
    await hosts[far].sync(ctx,a);
    assert.equal((await hosts[far].sync(ctx,b)).held.length,1);
    await repeats(ctx,choices,'rejected','refused');
    assert.deepEqual(read(b,photo),draft);
    assert.equal(sharedRevisions(ctx).includes(digest(draft)),false);
    // Answering the new review doesn't rewrite the outcome of the old one.
    const view=await hosts[far].view(b);
    await hosts[near].resolve(b,'second',[...view.record_holds,...view.file_holds].map(row=>pick(row,'take_theirs')));
    await repeats(ctx,choices,'rejected','answered again');
    assert.deepEqual(read(b,photo),latest);
  });

  test(near+' retry neither captures nor overwrites a newer outside edit',async t=>{
    const ctx=await conflict(t),{b}=ctx,choices=edited(ctx);
    await hosts[near].resolve(b,id,choices);
    put(b,source,'Written after the answer\n');
    await repeats(ctx,choices,'pending','dirty');
    const view=await hosts[far].view(b);
    assert.deepEqual([view.pending,view.dirty],[1,[source]]);
  });

  test(near+' resolution without a mutation still owns its ID',async t=>{
    const ctx=await conflict(t),{b,lost}=ctx,choices=theirs(ctx);
    // The first decision has to check the ID before releasing anything.
    const saved=await evidence(ctx);
    for(const [key,code] of [[lost,'mutation_reused'],['','invalid_request']]){
      await assert.rejects(hosts[near].resolve(b,key,choices),{code});
      assert.deepEqual(await evidence(ctx),saved);
    }
    await hosts[near].resolve(b,id,choices);
    const op={op:'create',id:'other',path:'Other.md',document:'Other\n'};
    await refused(ctx,'mutation_reused',host=>host.submit(b,id,op),'submit');
  });

  test('guard: '+near+' answers cannot be replayed under a new ID',async t=>{
    for(const plan of [edited,theirs]){
      const ctx=await conflict(t),{b}=ctx,choices=plan(ctx);
      await hosts[near].resolve(b,id,choices);
      await refused(ctx,'not_found',host=>host.resolve(b,'fresh',choices),'fresh ID');
      await hosts[far].sync(ctx,b);
      await refused(ctx,'not_found',host=>host.resolve(b,'fresh',choices),'fresh ID after exchange');
    }
  });

  test('guard: '+near+' a refused answer does not consume its ID',async t=>{
    const ctx=await conflict(t),{b}=ctx,[note,file]=edited(ctx);
    await refused(ctx,'hold_changed',host=>host.resolve(b,id,[note,{...file,revision:digest('stale')}]),'stale');
    await refused(ctx,'incomplete_review',host=>host.resolve(b,id,[note]),'partial');
    assert.equal((await hosts[near].resolve(b,id,[note,file])).receipt.state,'pending');
  });

  // acceptRemote has no ID of its own. The accepted list also contains
  // requests that were replaced by an edit, so membership is no evidence
  // that the logged files were chosen.
  test('guard: '+near+' acceptRemote keeps requiring the exact held set',async t=>{
    const ctx=await conflict(t),{b,lost}=ctx;
    for(const ids of [[],['other'],[lost,'other'],[lost,lost]])
      await refused(ctx,'wrong_rejections',host=>host.accept(b,ids),JSON.stringify(ids));
    await hosts[near].accept(b,[lost]);
    assert.deepEqual(read(b,photo),newer);
    await refused(ctx,'wrong_rejections',host=>host.accept(b,[lost]),'repeated');
    const replaced=await conflict(t);
    await hosts[near].resolve(replaced.b,id,edited(replaced));
    assert.deepEqual(marker(replaced.b).accepted,[replaced.lost]);
    await refused(replaced,'wrong_rejections',host=>host.accept(replaced.b,[replaced.lost]),'replaced by an edit');
  });
}
