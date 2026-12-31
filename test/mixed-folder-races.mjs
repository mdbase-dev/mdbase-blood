// Races and path swaps in checkouts that hold notes and attachments. Every
// trial moves one folder between mdbase-local and the Node host, so neither
// may leave a state that only it can finish.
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
const probe=process.env.MDBASE_PEER_PROBE||'build/host-probe';
const source='Start.md',photo='Maps/Earth.jpg',note='![Map]('+photo+')\n';
const before=Buffer.from([0,255,128,17,13,10]);
const newer=Buffer.from([65,1,0,7,253]);
const draft=Buffer.from([132,255,0,115,0,129,4]);
const extra=Buffer.from([9,0,254,8]);
const oldPhoto=Buffer.from([7,0,200,1,1]);
const draftNote='A local draft\n';
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const read=(root,path)=>fs.readFileSync(join(root,path));
const has=(root,path)=>fs.existsSync(join(root,path));
const mode=(root,path)=>fs.statSync(join(root,path)).mode&0o777;
const put=(root,path,value)=>{
  fs.mkdirSync(dirname(join(root,path)),{recursive:true});
  fs.writeFileSync(join(root,path),value);
};
const marker=root=>JSON.parse(read(root,'.mdbase/blood-replica/checkout.json')).payload;
const idAt=(root,path)=>Object.entries(marker(root).disk.object_ids).find(([,at])=>at===path)?.[0];

// Each call opens the folder afresh, as a separate process would.
async function node(root,use){
  const folder=ReplicaFolder.open(engine,root);
  try{return await use(folder);}finally{folder.close();}
}
const hosts={
  standalone:{
    capture:async(ctx,root)=>write(root,'capture'),
    sync:async(ctx,root)=>write(root,'sync',ctx.options),
    view:async root=>checkout(root,'view'),
    resolve:async(root,id,choices)=>write(root,'resolve',{id,choices}),
    // Stop once the newer head is durable, before its files are installed.
    // The edits then land in the same window as a save during log.read.
    async race(ctx,root,edit){
      const result=spawnSync(probe,['checkout','sync',root,JSON.stringify(ctx.options),'--apply'],{
        env:{...process.env,MDBASE_TEST_KILL_AFTER:'peer-commit'},encoding:'utf8',timeout:30000});
      assert.ifError(result.error);
      assert.equal(result.signal,'SIGKILL',result.stderr+result.stdout);
      // The log is durable but the new object hasn't been copied down.
      // Read-only status can name it without advancing the disk snapshot.
      const waiting=checkout(root,'status');
      assert.equal(waiting.head.seq,1);
      assert.deepEqual(waiting.missing_files,[{path:photo,revision:digest(newer),size:newer.length}]);
      assert.deepEqual(waiting.dirty,[]);
      assert.deepEqual(read(root,photo),before);
      edit();
    },
  },
  wasm:{
    capture:(ctx,root)=>node(root,folder=>folder.capture()),
    sync:(ctx,root,onRead)=>node(root,async folder=>{
      const log=StoredReplicaLog.open(engine,ctx.options.log);
      try{
        const sharedFiles=new SQLiteFileStore(ctx.options.shared_files);
        try{
          const route=!onRead?log:{
            get collection(){return log.collection;},
            get head(){return log.head;},
            read:async(...args)=>{const page=await log.read(...args);onRead();return page;},
            append:packet=>log.append(packet),
          };
          return await folder.sync(route,{sharedFiles});
        }finally{sharedFiles.close();}
      }finally{log.close();}
    }),
    view:root=>node(root,folder=>folder.view()),
    resolve:(root,id,choices)=>node(root,folder=>folder.resolveHolds(id,choices)),
    async race(ctx,root,edit){
      let saved=false;
      const once=()=>{if(!saved){saved=true;edit();}};
      // Whether this attempt reports the edit or holds it is up to the host.
      try{await hosts.wasm.sync(ctx,root,once);}
      catch(error){assert.ok(['dirty_checkout','capture_rejected'].includes(error.code),error.stack);}
      assert.equal(saved,true);
    },
  },
};

function workspace(t,files){
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','mixed-races-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const a=join(home,'camp'),b=join(home,'desk');
  const options={log:join(home,'history.db'),shared_files:join(home,'history.files')};
  for(const [path,data] of Object.entries(files))put(a,path,data);
  write(a,'init',{device:'camp',collection:'Hike',attachments:true});
  write(a,'sync',{...options,create:true});
  write(b,'join',{device:'desk',attachments:true,...options});
  return {a,b,options};
}
// A host may refuse an attempt that overlapped an edit. It may not refuse
// every later one, when nothing else is changing.
async function settle(ctx,root,name){
  const codes=[];
  for(let i=0;i<3;i++){
    try{return await hosts[name].sync(ctx,root);}
    catch(error){
      if(error.code===undefined)throw error;
      codes.push(error.code);
    }
  }
  assert.fail(name+' sync is wedged: '+codes.join(', '));
}
const choose=(rows,how)=>rows.map(({id,revision})=>({id,revision,how}));
async function clean(root,name){
  const view=await hosts[name].view(root);
  assert.deepEqual([view.held,view.dirty,view.missing],[[],[],[]]);
  assert.equal(has(root,'.mdbase-blood-txn'),false);
}
function withoutBytes(ctx,bytes){
  const db=new DatabaseSync(ctx.options.shared_files);
  try{assert.equal(db.prepare('DELETE FROM mdb_file_bytes WHERE revision=?').run(digest(bytes)).changes,1);}
  finally{db.close();}
  return ()=>{
    const store=new SQLiteFileStore(ctx.options.shared_files);
    try{store.put(digest(bytes),bytes);}finally{store.close();}
  };
}

// `near` works on the folder under test, `far` is the other host.
for(const [near,far] of [['standalone','wasm'],['wasm','standalone']]){
  async function keepDrafts(ctx,name){
    const {a,b}=ctx;
    const report=await settle(ctx,b,name);
    assert.equal(report.held.length,1);
    assert.deepEqual(read(b,photo),draft);
    assert.equal(String(read(b,source)),draftNote);
    const view=await hosts[name].view(b);
    assert.equal(view.reviewable,true);
    assert.equal(view.file_holds.length,1);
    assert.equal(view.file_holds[0].path,photo);
    assert.equal(view.file_holds[0].mine.revision,digest(draft));
    assert.equal(view.file_holds[0].theirs.revision,digest(newer));
    await hosts[name].resolve(b,'both',[...choose(view.file_holds,'keep_both'),...choose(view.record_holds,'keep_mine')]);
    await hosts[name].sync(ctx,b);
    await hosts[far].sync(ctx,a);
    for(const root of [a,b]){
      assert.deepEqual(read(root,photo),newer);
      assert.equal(String(read(root,source)),draftNote);
      const copies=Object.keys(marker(root).disk.assets).filter(path=>path!==photo);
      assert.equal(copies.length,1);
      assert.deepEqual(read(root,copies[0]),draft);
      await clean(root,name);
    }
  }
  const saveDrafts=root=>{put(root,photo,draft);put(root,source,draftNote);};

  test(near+' photo and note saved while a sync reads a newer photo are held, then resolved on '+far,async t=>{
    const ctx=workspace(t,{[source]:note,[photo]:before}),{a,b}=ctx;
    put(a,photo,newer);
    await hosts[far].sync(ctx,a);
    await hosts[near].race(ctx,b,()=>saveDrafts(b));
    assert.deepEqual(read(b,photo),draft);
    assert.equal(String(read(b,source)),draftNote);
    await keepDrafts(ctx,far);
  });

  test(near+' photo and note saved after a sync lacked bytes are held once the bytes return',async t=>{
    const ctx=workspace(t,{[source]:note,[photo]:before}),{a,b}=ctx;
    put(a,photo,newer);
    await hosts[far].sync(ctx,a);
    const restore=withoutBytes(ctx,newer);
    await assert.rejects(hosts[near].sync(ctx,b),{code:'file_missing'});
    assert.deepEqual(read(b,photo),before);
    saveDrafts(b);
    restore();
    await keepDrafts(ctx,near);
  });

  test(near+' interrupted stale captures recover exactly one hold on '+far,async t=>{
    for(const point of ['capturing','submitted','checkpoint']){
      const ctx=workspace(t,{[source]:note,[photo]:before}),{a,b}=ctx;
      put(a,photo,newer);
      await hosts[far].sync(ctx,a);
      const restore=withoutBytes(ctx,newer);
      await assert.rejects(hosts[near].sync(ctx,b),{code:'file_missing'});
      saveDrafts(b);
      if(near==='standalone')killCheckout(b,point,'capture');
      else {
        const child=spawnSync(process.execPath,['--no-warnings','test/journal-child.mjs',b,point,'replica','wasm','capture'],
          {encoding:'utf8',timeout:60000});
        assert.ifError(child.error);
        assert.equal(child.signal,'SIGKILL',point+' '+child.stderr+child.stdout);
      }
      restore();
      await keepDrafts(ctx,far);
    }
  });

  test(near+' photo deleted after a sync lacked bytes is a reviewable removal on '+far,async t=>{
    const ctx=workspace(t,{[source]:note,[photo]:before}),{a,b}=ctx;
    put(a,photo,newer);
    await hosts[far].sync(ctx,a);
    const restore=withoutBytes(ctx,newer);
    await assert.rejects(hosts[near].sync(ctx,b),{code:'file_missing'});
    fs.unlinkSync(join(b,photo));
    restore();
    const report=await settle(ctx,b,far);
    assert.equal(report.held.length,1);
    assert.equal(has(b,photo),false);
    const view=await hosts[far].view(b);
    assert.equal(view.reviewable,true);
    assert.equal(view.file_holds.length,1);
    const [row]=view.file_holds;
    assert.equal(row.path,photo);
    assert.equal(row.removed,true);
    assert.equal(row.theirs.revision,digest(newer));
    await hosts[near].resolve(b,'gone',choose([row],'keep_mine'));
    await hosts[near].sync(ctx,b);
    await hosts[far].sync(ctx,a);
    for(const root of [a,b]){
      assert.equal(has(root,photo),false);
      await clean(root,near);
    }
  });

  for(const [label,open] of [['different',before],['identical',newer]]){
    test(near+' keeps a private file private when it takes a deleted public name, '+label+' bytes',async t=>{
      const ctx=workspace(t,{[source]:'Start\n','public.png':open,'private.png':newer}),{a,b}=ctx;
      for(const root of [a,b]){
        fs.chmodSync(join(root,'public.png'),0o644);
        fs.chmodSync(join(root,'private.png'),0o600);
      }
      const id=idAt(a,'private.png');
      fs.unlinkSync(join(a,'public.png'));
      await hosts[far].capture(ctx,a);
      fs.renameSync(join(a,'private.png'),join(a,'public.png'));
      await hosts[far].sync(ctx,a);
      assert.equal(idAt(a,'public.png'),id);
      await hosts[near].sync(ctx,b);
      assert.equal(idAt(b,'public.png'),id);
      assert.equal(has(b,'private.png'),false);
      assert.deepEqual(read(b,'public.png'),newer);
      assert.equal(mode(b,'public.png').toString(8),'600');
      await clean(b,near);
    });
  }

  for(const [label,from,to] of [
    ['expanded attachment','data','data/raw.bin'],
    ['collapsed attachment','data/raw.bin','data'],
    ['expanded note','story.md','story.md/info.md'],
    ['collapsed note','story.md/info.md','story.md'],
  ]){
    test(near+' captures the '+label+' in one scan, then applies it on '+far,async t=>{
      const initial=from.endsWith('.md')?'old note\n':before;
      const current=to.endsWith('.md')?'a revised note\n':extra;
      const ctx=workspace(t,{[source]:'Start\n',[from]:initial}),{a,b}=ctx;
      fs.unlinkSync(join(a,from));
      if(from.includes('/'))fs.rmdirSync(dirname(join(a,from)));
      put(a,to,current);
      const result=await hosts[near].sync(ctx,a);
      assert.deepEqual(result.held,[]);
      await hosts[far].sync(ctx,b);
      for(const root of [a,b]){
        assert.deepEqual(read(root,to),Buffer.from(current));
        await clean(root,near);
      }
    });
  }

  test(near+' installs a directory where an old folder still has a file',async t=>{
    const ctx=workspace(t,{[source]:'Start\n',data:before}),{a,b}=ctx;
    fs.unlinkSync(join(a,'data'));
    await hosts[far].capture(ctx,a);
    put(a,'data/raw.bin',extra);
    await hosts[far].sync(ctx,a);
    await hosts[near].sync(ctx,b);
    assert.deepEqual(read(b,'data/raw.bin'),extra);
    assert.deepEqual(Object.keys(marker(b).disk.assets),['data/raw.bin']);
    await clean(b,near);
    await clean(b,far);
  });

  async function fileForDirectory(ctx){
    const {a}=ctx;
    fs.unlinkSync(join(a,'data/raw.bin'));
    await hosts[far].capture(ctx,a);
    fs.rmdirSync(join(a,'data'));
    put(a,'data',extra);
    await hosts[far].sync(ctx,a);
  }
  test(near+' installs a file where an old folder still has a directory',async t=>{
    const ctx=workspace(t,{[source]:'Start\n','data/raw.bin':before}),{b}=ctx;
    await fileForDirectory(ctx);
    await hosts[near].sync(ctx,b);
    assert.deepEqual(read(b,'data'),extra);
    assert.deepEqual(Object.keys(marker(b).disk.assets),['data']);
    await clean(b,near);
    await clean(b,far);
  });
  test(near+' replaces the empty directory left behind by an earlier sync',async t=>{
    const ctx=workspace(t,{[source]:'Start\n','data/raw.bin':before}),{a,b}=ctx;
    fs.unlinkSync(join(a,'data/raw.bin'));
    await hosts[far].sync(ctx,a);
    await hosts[near].sync(ctx,b);
    assert.deepEqual(fs.readdirSync(join(b,'data')),[]);
    fs.rmdirSync(join(a,'data'));
    put(a,'data',extra);
    await hosts[far].sync(ctx,a);
    await hosts[near].sync(ctx,b);
    assert.deepEqual(read(b,'data'),extra);
    await clean(b,far);
  });
  test(near+' refuses to replace a directory with untracked content, then finishes once it is moved',async t=>{
    const ctx=workspace(t,{[source]:'Start\n','data/raw.bin':before}),{b}=ctx;
    put(b,'data/.private','not tracked');
    await fileForDirectory(ctx);
    for(const name of [near,far]){
      await assert.rejects(hosts[name].sync(ctx,b));
      assert.equal(String(read(b,'data/.private')),'not tracked');
      assert.deepEqual(read(b,'data/raw.bin'),before);
      assert.equal(String(read(b,source)),'Start\n');
      assert.equal(has(b,'.mdbase-blood-txn'),false);
    }
    fs.renameSync(join(b,'data/.private'),join(b,'.private'));
    await hosts[near].sync(ctx,b);
    assert.deepEqual(read(b,'data'),extra);
    assert.equal(String(read(b,'.private')),'not tracked');
    await clean(b,near);
  });

  // A byte edit wins over a remote deletion, but a move of a deleted file
  // does not. It gives a real deletion to compare with the unsent file.
  for(const deletion of [false,true]){
    test(near+' holds a new file beside a replaced photo'+(deletion?' and a deleted one':'')+' as not logged',async t=>{
      const ctx=workspace(t,{[source]:note,[photo]:before,...(deletion?{'Old.jpg':oldPhoto}:{})}),{a,b}=ctx;
      put(b,photo,draft);
      put(b,'New.bin',extra);
      put(b,'New.md',draftNote);
      if(deletion)fs.renameSync(join(b,'Old.jpg'),join(b,'Moved.jpg'));
      await hosts[near].capture(ctx,b);
      put(a,photo,newer);
      if(deletion)fs.unlinkSync(join(a,'Old.jpg'));
      await hosts[far].sync(ctx,a);
      const report=await hosts[near].sync(ctx,b);
      assert.equal(report.held.length,1);
      const mine={[photo]:draft,'New.bin':extra,...(deletion?{'Moved.jpg':oldPhoto}:{})};
      for(const [path,bytes] of Object.entries(mine))assert.deepEqual(read(b,path),bytes);
      const views=[await hosts[near].view(b),await hosts[far].view(b)];
      assert.deepEqual(views[0].file_holds,views[1].file_holds);
      const [{file_holds:rows,record_holds:notes,reviewable}]=views;
      assert.deepEqual(views[1].record_holds,notes);
      assert.deepEqual(notes.map(row=>[row.path,row.reason]),[['New.md','not_logged']]);
      assert.equal(reviewable,true);
      assert.deepEqual(Object.fromEntries(rows.map(row=>[row.path,row.reason])),
        {[photo]:'conflict','New.bin':'not_logged',...(deletion?{'Moved.jpg':'deleted_elsewhere'}:{})});
      const added=rows.find(row=>row.path==='New.bin');
      assert.equal(added.mine.revision,digest(extra));
      assert.equal(added.theirs,undefined);
      await hosts[far].resolve(b,'mine',choose([...rows,...notes],'keep_mine'));
      await hosts[near].sync(ctx,b);
      await hosts[far].sync(ctx,a);
      for(const root of [a,b]){
        assert.equal(String(read(root,'New.md')),draftNote);
        assert.deepEqual(Object.keys(marker(root).disk.assets).sort(),Object.keys(mine).sort());
        for(const [path,bytes] of Object.entries(mine))assert.deepEqual(read(root,path),bytes);
        await clean(root,near);
      }
    });
  }
}
