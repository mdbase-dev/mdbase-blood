// Linux only. Check the order of the real system calls behind the opt-in
// v4 file transaction (commitMode sqlite), for both state hosts.
//
//   node --no-warnings --test --test-concurrency=1 test/publication-order.mjs
//
// publication-order.c records each rename, link, unlink, SQLite write and
// sync below the collection. All processes in one trial append to the same
// trace, so a sync that a killed writer never made is still owed by whoever
// recovers its journal. The checks ask what is still unsynced at a decisive
// call. They never count syncs. MDBASE_ORDER_HOST selects another standalone
// binary and MDBASE_TEST_DIR another place for the fixtures.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {closeSync,cpSync,existsSync,fstatSync,mkdirSync,mkdtempSync,openSync,
  readFileSync,readdirSync,realpathSync,rmSync,writeSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const self=fileURLToPath(import.meta.url);
if(process.argv[2]==='host'){
  const [root,name,input,options]=process.argv.slice(3);
  const {LocalFolder}=await import('../lib/local-folder.mjs');
  const folder=await LocalFolder.open(root,name==='init'?{timezone:'UTC'}:null,{...JSON.parse(options),backend:'wasm'});
  let reply;
  try{if(name!=='init')reply=await folder.call(name,JSON.parse(input));}
  finally{await folder.close();}
  if(reply?.error)throw Error(JSON.stringify(reply.error));
}else if(process.platform!=='linux')test('publication order',{skip:'requires Linux'},()=>{});
else suite();

function suite(){
  // A note in its own directory. No sync of the root can stand in for its parent.
  const note='Daily/A.md', txn='.mdbase-blood-txn', state='.mdbase/blood', store=state+'/blood-v1.sqlite';
  const wal=store+'-wal';
  const original='original\n', saved='saved\n', outside='outside!\n';
  assert.equal(original.length,outside.length);
  const standalone=resolve(process.env.MDBASE_ORDER_HOST||'build/mdbase-local');
  const save={ops:[{op:'update',target:note,body:saved}]};
  let home,probe;
  before(()=>{
    home=realpathSync(mkdtempSync(resolve(process.env.MDBASE_TEST_DIR||'build','publication-order-')));
    probe=join(home,'probe.so');
    const built=spawnSync(process.env.CC||'cc',['-std=c11','-O2','-Wall','-Wextra','-Werror','-shared','-fPIC',
      join(dirname(self),'publication-order.c'),'-o',probe,'-ldl'],{encoding:'utf8'});
    assert.ifError(built.error);
    assert.equal(built.status,0,built.stderr);
  });
  after(()=>{if(home)rmSync(home,{recursive:true,force:true});});

  // Run one command in its own process. Tracing starts only with a trial.
  function host(backend,root,name,input={},options={},env){
    const flags=Object.entries({'--commit-mode':options.commitMode,'--state-journal':options.stateJournal})
      .flatMap(([flag,value])=>value?[flag,value]:[]);
    const [binary,args]=backend==='standalone'
      ?[standalone,['-C',root,...(name==='init'?['init','--timezone','UTC']:[name,JSON.stringify(input)]),
        ...(name==='batch'?['--apply',...flags]:[])]]
      :[process.execPath,['--no-warnings',self,'host',root,name,JSON.stringify(input),JSON.stringify(options)]];
    const result=spawnSync(binary,args,{encoding:'utf8',timeout:60000,
      env:{...process.env,...(env&&{LD_PRELOAD:probe,...env})}});
    assert.ifError(result.error);
    return {...result,about:backend+' '+name+': '+(result.stderr+result.stdout).slice(-600)};
  }
  function finished(result){
    assert.equal(result.signal,null,result.about);
    assert.equal(result.status,0,result.about);
  }
  function trial(backend,mode,run,{seeded=true}={}){
    const dir=mkdtempSync(join(home,'trial-'));
    const root=join(dir,'notes'), trace=join(dir,'trace');
    try{
      mkdirSync(root);
      finished(host(backend,root,'init'));
      finished(host(backend,root,'batch',{ops:[{op:'create',path:note,body:original}]},
        {stateJournal:mode,...(seeded&&{commitMode:'sqlite'})}));
      // Later checks assume that everything before the trace is settled.
      assert.deepEqual(readdirSync(join(root,state)).filter(n=>/-(wal|journal)$/.test(n)),[]);
      const traced=(name,input,options,env={})=>host(backend,root,name,input,options,
        {MDBASE_ORDER_ROOT:root,MDBASE_ORDER_TRACE:trace,MDBASE_ORDER_NOTE:join(root,note),...env});
      return run({root,
        save:env=>traced('batch',save,{commitMode:'sqlite'},env),
        // An ordinary open. It does not know which mode the writer used.
        reopen:env=>traced('get',{target:note},{},env),
        events:()=>existsSync(trace)?readFileSync(trace,'utf8').trimEnd().split('\n').map(line=>{
          const [call,rc,path,from]=line.split('\t');
          return {call,rc:Number(rc),path,from};
        }):[],
      });
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
  function died(result){assert.equal(result.signal,'SIGKILL','the cut was not reached. '+result.about);}

  // Look at a copy. Opening the original could settle what we are testing.
  function token(root){
    const dir=mkdtempSync(join(home,'copy-'));
    try{
      cpSync(join(root,state),dir,{recursive:true});
      const db=new DatabaseSync(join(dir,basename(store)));
      try{return db.prepare('SELECT token FROM local_publication').get().token;}
      finally{db.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
  const body=root=>readFileSync(join(root,note),'utf8');
  function settled(root,text){
    assert.equal(existsSync(join(root,txn)),false,'the journal is still active');
    assert.ok(body(root).endsWith(text),'wrong note after recovery: '+JSON.stringify(body(root)));
  }

  const publishes=e=>e.call==='rename'&&!e.rc&&e.path===txn;
  // Dropping either pin, or moving the journal away, starts retirement.
  const releases=e=>!e.rc&&(e.call==='unlink'&&/^\.mdbase-blood-txn\/0\.(old|new)$/.test(e.path)||
    e.call==='rename'&&e.from===txn);
  const changesState=e=>!e.rc&&(e.call==='write'&&e.path===wal||e.call==='unlink'&&e.path===store+'-journal');
  function find(events,matches,what,start=0){
    const i=events.findIndex((e,at)=>at>=start&&matches(e));
    assert.notEqual(i,-1,'the trace has no '+what);
    return i;
  }

  // Everything still unsynced immediately before events[end]. A directory
  // stands for its names and a SQLite file for its contents.
  function unsynced(events,end){
    const names=new Set(), contents=new Set(), sidecars=new Set();
    for(const {call,rc,path,from} of events.slice(0,end)){
      if(rc)continue;
      if(call==='sync'){names.delete(path);contents.delete(path);}
      if(call==='write'){
        contents.add(path);
        // SQLite removes its sidecars, so the first write follows a create.
        if(path!==store&&!sidecars.has(path)){sidecars.add(path);names.add(dirname(path));}
      }
      if(['rename','link','unlink'].includes(call)){
        if(path)names.add(dirname(path));
        if(from&&call==='rename')names.add(dirname(from));
      }
      if(call==='unlink'){contents.delete(path);sidecars.delete(path);}
      if(call==='rename'&&names.delete(from))names.add(path);
    }
    return [...names,...contents];
  }
  function requireSynced(events,end,paths,when){
    const missing=unsynced(events,end).filter(path=>paths.includes(path));
    const recent=events.slice(Math.max(0,end-12),end+1).map(e=>[e.call,e.rc||'',e.from&&e.from+' ->',e.path].filter(Boolean).join(' '));
    assert.equal(missing.length,0,'Not synced '+when+': '+missing.join(', ')+'. The last calls were:\n  '+recent.join('\n  '));
  }
  const database=[store,wal,state];
  function checkRelease(events,start=0){
    const release=find(events,releases,'journal retirement',start);
    requireSynced(events,release,[...database,dirname(note)],'before retiring the journal');
    return release;
  }
  function checkSave(events){
    const publish=find(events,publishes,'journal publication');
    requireSynced(events,publish,database,'before publishing the journal');
    const release=checkRelease(events,publish);
    const decision=events.slice(0,release).findLastIndex(changesState);
    assert.ok(decision>publish,'the trace has no SQLite commit between publication and retirement');
    requireSynced(events,decision,[dirname(note),txn,'.'],'before SQLite commits');
    return {publish,release};
  }

  // Cuts inside COMMIT. At "decided" the new token is visible to any later
  // connection, but the sync that makes it durable has not been made.
  function cuts(backend,mode){
    if(mode==='delete')return {undecided:'before sync .sqlite 1',decided:'after unlink .sqlite-journal 1'};
    const syncs=trial(backend,mode,t=>{
      finished(t.save());
      const events=t.events(), publish=find(events,publishes,'journal publication');
      return events.slice(publish,find(events,releases,'journal retirement',publish))
        .filter(e=>e.call==='sync'&&e.path===wal).length;
    });
    assert.ok(syncs,'the WAL was not synced between publication and retirement');
    return {undecided:'after write .sqlite-wal 1',decided:'before sync .sqlite-wal '+syncs};
  }
  function killWriter(t,cut,committed){
    const prior=token(t.root);
    died(t.save({MDBASE_ORDER_CUT:cut}));
    assert.equal(token(t.root)!==prior,committed,'the cut missed the intended side of COMMIT');
    assert.ok(body(t.root).endsWith(saved));
    assert.ok(existsSync(join(t.root,txn,'0.old')));
  }

  // Search the notes and any active journal. Private state may hold copies,
  // and a retired journal is only waiting to be deleted.
  function keepsOutside(root,when){
    const files=readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
      .map(e=>join(e.parentPath,e.name))
      .filter(p=>!/^\.mdbase(\/|-blood-retired-)/.test(p.slice(root.length+1)));
    assert.ok(files.some(p=>readFileSync(p,'utf8').endsWith(outside)),'the outside edit was lost '+when);
  }

  for(const backend of ['standalone','wasm'])for(const mode of ['delete','wal']){
    const id=backend+' '+mode+': ';
    test(id+'a save syncs its decision before retirement',()=>trial(backend,mode,t=>{
      finished(t.save());
      const events=t.events();
      const {publish,release}=checkSave(events);
      const synced=events.slice(publish,release).filter(e=>e.call==='sync'&&!e.rc).map(e=>e.path);
      assert.ok(synced.includes(mode==='wal'?wal:state));
      settled(t.root,saved);
    }));
    test(id+'the first token is durable before the journal is published',()=>trial(backend,mode,t=>{
      finished(t.save());
      checkSave(t.events());
      settled(t.root,saved);
    },{seeded:false}));
    test(id+'a first token left unsynced by a dead writer is flushed before use',()=>{
      const cut=trial(backend,mode,t=>{
        finished(t.save());
        const events=t.events();
        const commits=events.slice(0,find(events,publishes,'journal publication')).filter(e=>
          mode==='wal'?e.call==='sync'&&e.path===wal:e.call==='unlink'&&!e.rc&&e.path===store+'-journal').length;
        return mode==='wal'?'before sync .sqlite-wal '+commits:'after unlink .sqlite-journal '+commits;
      },{seeded:false});
      trial(backend,mode,t=>{
        died(t.save({MDBASE_ORDER_CUT:cut,MDBASE_ORDER_ANYTIME:'1'}));
        assert.equal(existsSync(join(t.root,txn)),false);
        assert.match(token(t.root),/^[0-9a-f]{64}$/);
        const start=t.events().length;
        assert.ok(unsynced(t.events(),start).includes(mode==='wal'?wal:state));
        finished(t.save());
        checkSave(t.events());
        settled(t.root,saved);
      },{seeded:false});
    });
    for(const side of ['undecided','decided']){
      test(id+'recovery flushes the database after a death with COMMIT '+side,()=>{
        const cut=cuts(backend,mode)[side];
        trial(backend,mode,t=>{
          killWriter(t,cut,side==='decided');
          const start=t.events().length;
          finished(t.reopen());
          const events=t.events(), release=checkRelease(events,start);
          // Recovery cannot know which syncs its predecessor completed.
          const flush=mode==='wal'?[wal,store]:[state];
          assert.ok(events.slice(start,release).some(e=>e.call==='sync'&&!e.rc&&flush.includes(e.path)),
            'recovery retired the journal without a database sync of its own');
          settled(t.root,side==='decided'?saved:original);
        });
      });
    }
    test(id+'a restarted restore syncs the note directory before releasing 0.old',()=>{
      const {undecided}=cuts(backend,mode);
      trial(backend,mode,t=>{
        killWriter(t,undecided,false);
        died(t.reopen({MDBASE_ORDER_CUT:'after link '+note+' 1'}));
        assert.ok(body(t.root).endsWith(original));
        assert.ok(existsSync(join(t.root,txn,'0.old')));
        const start=t.events().length;
        assert.ok(unsynced(t.events(),start).includes(dirname(note)));
        finished(t.reopen());
        checkRelease(t.events(),start);
        settled(t.root,original);
      });
    });
    test(id+'a write to the replaced file during COMMIT is kept',()=>{
      const {decided}=cuts(backend,mode);
      trial(backend,mode,t=>{
        // The save may report either outcome. Only the bytes matter here.
        const result=t.save({MDBASE_ORDER_CUT:decided,MDBASE_ORDER_OUTSIDE:outside});
        assert.equal(result.signal,null,result.about);
        assert.ok(t.events().some(e=>e.call==='outside'),'the outside write was not made. '+result.about);
        keepsOutside(t.root,'by the writer');
        t.reopen();
        keepsOutside(t.root,'by the next open');
      });
    });
    test(id+'a write to the replaced file before recovery is kept',()=>{
      const {decided}=cuts(backend,mode);
      trial(backend,mode,t=>{
        const fd=openSync(join(t.root,note),'r+');
        try{
          killWriter(t,decided,true);
          writeSync(fd,outside,fstatSync(fd).size-outside.length);
        }finally{closeSync(fd);}
        keepsOutside(t.root,'by the fixture');
        t.reopen();
        keepsOutside(t.root,'by recovery');
      });
    });
  }
}
