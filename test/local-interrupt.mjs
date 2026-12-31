import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync,existsSync,mkdtempSync,rmSync,writeFileSync,readdirSync,lstatSync,utimesSync,mkdirSync,appendFileSync,unlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {openLibraryProcess} from '../lib/library-process.mjs';
import {LocalFolder} from '../lib/local-folder.mjs';

// Optional upgrade/rollback test. Only the interrupted writer runs in the
// other checkout. Setup, recovery and both subsequent opens stay here.
const writer=resolve(process.env.MDBASE_TEST_WRITER_ROOT??fileURLToPath(new URL('..',import.meta.url)));
const child=join(writer,'test','journal-child.mjs');
const probe=join(writer,'build','host-probe');
const before=['before-prepare','prepared','published','backup-0','backup-1','install-1','install-2','backup-3'];
const after=['committed','release-new','retired','before-identity','identity'];
const folder=()=>mkdtempSync(resolve(process.env.MDBASE_TEST_DIR||'build','local-crash-'));
const pairs=process.env.MDBASE_TEST_STANDALONE
  ? [['standalone','native'],['wasm','standalone'],['standalone','standalone']]
  : [['native','wasm'],['wasm','native']];
function launch(root,backend,init=null,stateJournal) {
  return backend==='standalone'?openLibraryProcess(root,init,{stateJournal}):LocalFolder.open(root,init,{backend,stateJournal});
}
const open=(root,backend)=>launch(root,backend);
const identityCuts=backend=>backend==='standalone'?['during-identity','before-commit']:[];
function kill(root,phase,backend,op='local',id) {
  const hosted=backend==='standalone';
  const input=op==='resolve'?{id,how:'take_theirs'}:
    op==='events'?{ops:[{op:'update',target:'A.md',body:'saved\n'}]}:{ops:[
    {op:'rename',target:'A.md',to:'C.md'},
    {op:'delete',target:'D.md'},
  ]};
  const args=hosted?[root,op==='resolve'?'resolve_hold':'batch',JSON.stringify(input)]
    :['--no-warnings',child,root,phase,op,backend];
  const result=spawnSync(hosted?probe:process.execPath,args,{
    cwd:writer,
    encoding:'utf8',timeout:30000,env:{...process.env,MDBASE_TEST_KILL_AFTER:phase,MDBASE_TEST_WRITE_CHECK:op==='events'?'events':'folder'},
  });
  assert.equal(result.error,undefined);
  assert.equal(result.signal,'SIGKILL',phase+' '+result.stderr);
}
async function initial(root,backend,stateJournal) {
  const c=await launch(root,backend,{timezone:'UTC'},stateJournal);
  try {
    const res=await c.call('batch',{ops:[
      {op:'create',path:'A.md',body:'original\n'},
      {op:'create',path:'B.md',body:'hello [[A]]\n'},
      {op:'create',path:'D.md',body:'to delete\n'},
    ]});
    assert.ok(res.ok,JSON.stringify(res));
    return res.ok;
  } finally { await c.close(); }
}
function inspect(root,stateJournal) {
  const db=new DatabaseSync(join(root,'.mdbase','blood','blood-v1.sqlite'),{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    if(stateJournal)assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,stateJournal);
    return db.prepare('SELECT * FROM pending').all();
  } finally { db.close(); }
}

for(const [backend,other] of pairs) {
  const post=[...after,...identityCuts(backend)];
  test(backend+' SIGKILL and open with '+other+' preserves record IDs and backlink bytes',async t=>{
    for(const phase of [...before,...post]) {
      const root=folder();
      const committed=post.includes(phase);
      const file=path=>join(root,path);
      try {
        const [a,b,d]=await initial(root,other);
        kill(root,phase,backend);
        const pending=inspect(root);
        assert.equal(pending.length,['before-prepare','identity'].includes(phase)?0:1,phase);
        if(pending.length)assert.doesNotMatch(pending[0].payload,/hello|to delete/);
        for(const side of [other,backend]){
          const c=await open(root,side);
          try {
            const get=async target=>(await c.call('get',{target})).ok;
            const name=committed?'C.md':'A.md', removed=committed?'A.md':'C.md';
            const ref=committed?'hello [[C]]\n':'hello [[A]]\n';
            assert.equal((await get(name)).id,a.id,phase);
            assert.equal((await get('A.md')).path,name,phase);
            assert.equal((await get({id:a.id})).revision,a.revision,phase);
            assert.equal((await get(b)).id,b.id,phase);
            assert.equal((await get(b)).body,ref,phase);
            assert.equal((await get(d))?.id,committed?undefined:d.id,phase);
            assert.equal((await c.call('links',{target:a})).ok.backlinks[0],b.id,phase);
            assert.equal(existsSync(file(removed)),false,phase);
            assert.equal(existsSync(file('D.md')),!committed,phase);
            assert.equal(readFileSync(file('B.md'),'utf8'),ref,phase);
            assert.equal(readFileSync(file(name),'utf8'),'original\n',phase);
            for(const path of ['B.md',name])assert.equal(lstatSync(file(path)).nlink,1,phase);
            assert.equal(existsSync(file('.mdbase-blood-txn')),false,phase);
          } finally { await c.close(); }
        }
        assert.deepEqual(inspect(root),[],phase);
      } finally { rmSync(root,{recursive:true,force:true}); }
    }
    t.diagnostic((before.length+post.length)+' process deaths across publication, rollback and metadata commit');
  });

  test(other+' refuses to infer a '+backend+' commit from unrelated file edits',async t=>{
    const root=folder();
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const [a]=await initial(root,other);
    kill(root,'before-identity',backend);
    const file=join(root,'B.md');
    const intended=readFileSync(file,'utf8');
    writeFileSync(file,'outside edit');
    await assert.rejects(open(root,other),/neither side|do not match the prepared identity/);
    assert.equal(readFileSync(file,'utf8'),'outside edit');
    assert.equal(inspect(root).length,1);
    writeFileSync(file,intended);
    const c=await open(root,other);
    try { assert.equal((await c.call('get',{target:a})).ok.path,'C.md'); }
    finally { await c.close(); }
    assert.deepEqual(inspect(root),[]);
  });
}

const resolveBefore=['prepared','published','backup-0','install-0'];
const resolveAfter=['committed','release-new','retired','before-identity','identity'];
for(const [backend,other] of pairs) {
  const post=[...resolveAfter,...identityCuts(backend)];
  test(backend+' interrupted hold resolution keeps or releases the hold on '+other+' reopen',async t=>{
    for(const phase of [...resolveBefore,...post]) {
      const root=folder(),resolved=post.includes(phase);
      const file=join(root,'A.md');
      try {
        const [r]=await initial(root,other);
        const db=await open(root,backend);
        try {
          writeFileSync(file,'outside\n');
          const saved=await db.call('apply',{ops:[{op:'replace',target:r,document:'inside\n'}]});
          assert.equal(saved.ok[0].body,'inside\n');
          assert.equal((await db.call('holds',{})).ok[0].id,r.id);
        } finally { await db.close(); }
        kill(root,phase,backend,'resolve',r.id);
        const next=await open(root,other);
        try {
          assert.equal((await next.call('get',{target:r})).ok.body,'inside\n',phase);
          assert.equal((await next.call('holds',{})).ok.length,resolved?0:1,phase);
          assert.equal(readFileSync(file,'utf8'),resolved?'inside\n':'outside\n',phase);
          if(!resolved){
            assert.equal((await next.call('resolve_hold',{id:r.id,how:'keep_mine'})).ok,null);
            assert.equal((await next.call('get',{target:r})).ok.body,'outside\n');
          }
        } finally { await next.close(); }
        assert.deepEqual(inspect(root),[]);
      } finally { rmSync(root,{recursive:true,force:true}); }
    }
    t.diagnostic((resolveBefore.length+post.length)+' interruptions with a live hold');
  });
}

if(process.env.MDBASE_TEST_STANDALONE) {
  test('the default save compares fresh bytes and the complete set of names after publication',async t=>{
    for(const kind of ['replace','introduce','remove','type','boundary','config']) {
      const root=folder(),name=p=>join(root,p);
      try {
        const [a,b]=await initial(root,'native');
        mkdirSync(name('Child'));
        writeFileSync(name('Child/Note.md'),'real note');
        const victim=name('D.md');
        const operation=JSON.stringify({ops:[{op:'rename',target:a,to:'C.md'}]});
        const worker=spawn(probe,[root,'batch',operation],
          {cwd:writer,env:{...process.env,MDBASE_TEST_PAUSE:'published'},timeout:30000});
        worker.stdin.on('error',()=>{});
        const close=once(worker,'close');
        let log='';
        worker.stderr.setEncoding('utf8').on('data',chunk=>log+=chunk);
        try {
          const result=await Promise.race([once(worker.stdout,'data'),close]);
          assert.equal(String(result[0]),'paused\n',kind+' '+log);
          switch(kind) {
            case 'replace': {
              const before=lstatSync(victim);
              writeFileSync(victim,'my change\n');
              utimesSync(victim,before.atime,before.mtime);
              break;
            }
            case 'introduce': writeFileSync(name('New.md'),'new'); break;
            case 'remove': unlinkSync(victim); break;
            case 'type':
              mkdirSync(name('_mdbase/types'));
              writeFileSync(name('_mdbase/types/task.md'),'new schema');
              break;
            case 'boundary': writeFileSync(name('Child/mdbase.yaml'),''); break;
            case 'config': appendFileSync(name('mdbase.yaml'),'\n# edited\n'); break;
          }
        } finally {
          worker.stdin.end('check\n');
          await close;
        }
        assert.equal(worker.exitCode,0,log);
        assert.equal(JSON.parse(log).error.code,'conflict',kind);
        assert.deepEqual(inspect(root),[]);
        assert.equal(existsSync(name('.mdbase-blood-txn')),false);
        assert.equal(existsSync(name('C.md')),false);
        assert.equal(readFileSync(name(a.path),'utf8'),a.body);
        assert.equal(readFileSync(name(b.path),'utf8'),b.body);
        if(kind==='replace')assert.equal(readFileSync(victim,'utf8'),'my change\n');
        if(kind==='remove')assert.equal(existsSync(victim),false);
        if(kind==='introduce')assert.equal(readFileSync(name('New.md'),'utf8'),'new');
      } finally {rmSync(root,{recursive:true,force:true});}
    }
  });
}

function addWatchedNotes(root) {
  mkdirSync(join(root,'Notes'));
  for(let i=0;i<156;i++)writeFileSync(join(root,'Notes',i+'.md'),'body\n');
}

// The native host needs SystemFs for inotify. Cut the process at the real
// SQLite transitions there. The JS writers can also stop on journal steps
// without changing the filesystem provider in their separate guard child.
if(process.platform==='linux'&&!process.env.MDBASE_TEST_WRITER_ROOT){
  for(const [backend,other] of pairs) {
    const hosted=backend==='standalone';
    const pre=hosted?['before-prepare','prepared']:
      ['before-prepare','prepared','published','backup-0','install-0'];
    const post=hosted?['before-identity','during-identity','before-commit','identity']:after;
    for(const stateJournal of [undefined,'wal'])test(
      backend+' event policy interruption recovers on '+other+' with '+(stateJournal??'default')+' state',async t=>{
      for(const phase of [...pre,...post]){
        const root=folder();
        try {
          const [a,b]=await initial(root,other,stateJournal);
          addWatchedNotes(root);
          kill(root,phase,backend,'events');
          const committed=post.includes(phase);
          assert.equal(inspect(root,stateJournal).length,['before-prepare','identity'].includes(phase)?0:1,phase);
          for(const host of [other,backend]){
            const db=await open(root,host);
            try {
              const result=await db.call('get',{target:'A.md'});
              assert.equal(result.ok.id,a.id,phase);
              assert.equal(result.ok.body,committed?'saved\n':'original\n',phase);
              assert.equal(result.ok.revision===a.revision,!committed,phase);
              assert.equal((await db.call('get',{target:b})).ok.body,b.body);
              assert.equal(readFileSync(join(root,'A.md'),'utf8'),result.ok.body,phase);
              assert.equal(lstatSync(join(root,'A.md')).nlink,1);
              assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
              assert.deepEqual(inspect(root),[]);
            }finally{await db.close();}
          }
        }finally{rmSync(root,{recursive:true,force:true});}
      }
      t.diagnostic((pre.length+post.length)+' interruptions with event checks requested');
    });
  }
  if(process.env.MDBASE_TEST_STANDALONE){
    test('native event check catches an unrelated edit after preparing the identity transaction',async t=>{
      const root=folder();
      try{
        const [a]=await initial(root,'native');
        addWatchedNotes(root);
        const other=join(root,'Notes','20.md');
        const operation=JSON.stringify({ops:[{op:'update',target:'A.md',body:'not installed\n'}]});
        const worker=spawn(probe,[root,'batch',operation],{cwd:writer,timeout:30000,
          env:{...process.env,MDBASE_TEST_PAUSE:'prepared',MDBASE_TEST_WRITE_CHECK:'events'}});
        worker.stdin.on('error',()=>{});
        const close=once(worker,'close');
        let log='';
        worker.stderr.setEncoding('utf8').on('data',chunk=>log+=chunk);
        try{
          const [message]=await Promise.race([once(worker.stdout,'data'),close]);
          assert.equal(String(message),'paused\n',log);
          const info='/proc/'+worker.pid+'/fdinfo';
          if(existsSync(info)){
            const watched=readdirSync(info).some(fd=>readFileSync(join(info,fd),'utf8').includes('inotify wd:'));
            t.diagnostic(watched?'verified active Linux watches':'watch unavailable, verifying full fallback');
          }
          writeFileSync(other,'edit\n');
        }finally{
          worker.stdin.end('check\n');
          await close;
        }
        assert.equal(worker.exitCode,0,log);
        assert.equal(JSON.parse(log).error.code,'conflict');
        assert.equal(readFileSync(other,'utf8'),'edit\n');
        assert.equal(readFileSync(join(root,'A.md'),'utf8'),a.body);
        assert.deepEqual(inspect(root),[]);
        assert.equal(existsSync(join(root,'.mdbase-blood-txn')),false);
      }finally{rmSync(root,{recursive:true,force:true});}
    });
  }
}
