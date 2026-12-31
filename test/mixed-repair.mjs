// The shared attachment bytes can be lost while the log survives. A checkout
// that confirmed part of that log may put its own verified copies back. It
// must never share a draft, guess at a damaged row or touch its own folder.
// The main suite starts the real commands. Fault tests use the probe builds
// and the same Node functions, interrupted before or after a durable step.
// Titles starting with "guard" cover the fixtures and pass without repair.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import * as fs from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {binary} from './standalone-checkout.mjs';
import {openBackup} from '../lib/backup.mjs';
import {loadEngine} from '../lib/node.mjs';
import {SQLiteFileStore} from '../lib/stored-files.mjs';

const engine=await loadEngine('wasm');
const source='Start.md',photo='Maps/Earth 🗺.jpg',empty='Null.bin',old='Old.jpg';
const before=Buffer.from([0,255,128,17,13,10]);
const newer=Buffer.from([65,1,0,7,253]);
const latest=Buffer.from([65,2,0,9]);
const removed=Buffer.from([7,0,200,1,1,3,3]);
const none=Buffer.alloc(0);
const draft=Buffer.from([132,255,0,115,0,129,4,4]);
const loose=Buffer.from([9,0,254,8,8,8,8,8,8]);
const stray=Buffer.from([1,1,2,3,5,8,13,21,34,55]);
// Every version in the log, including the initial, replaced and deleted ones.
const history=[before,none,newer,removed,latest];
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const byRevision=(a,b)=>a.revision<b.revision?-1:1;
const refs=list=>list.map(bytes=>({revision:digest(bytes),size:bytes.length})).sort(byRevision);
const total=list=>({count:list.length,bytes:list.reduce((sum,bytes)=>sum+bytes.length,0)});
const read=(root,path)=>fs.readFileSync(join(root,path));
const has=(root,path)=>fs.existsSync(join(root,path));
const put=(root,path,value)=>{
  fs.mkdirSync(dirname(join(root,path)),{recursive:true});
  fs.writeFileSync(join(root,path),value);
};
const privateFiles=root=>join(root,'.mdbase/blood-replica/files.sqlite');
const local=resolve(binary),nodeCli=resolve('bin/mdbase-blood.mjs');

// A refusal has a code or message and no report. The Node CLI exits with 2
// for an error, and 1 for a valid report on something unfinished.
function run(command,args){
  const result=spawnSync(command,args,{encoding:'utf8',input:'',timeout:60000,maxBuffer:64*1024*1024,
    env:{...process.env,NODE_NO_WARNINGS:'1'}});
  assert.ifError(result.error);
  assert.equal(result.signal,null,result.stderr);
  return result;
}
function native(action,root,input,apply=true){
  const result=run(local,['checkout',action,root,...(input?[JSON.stringify(input)]:[]),...(apply?['--apply']:[])]);
  assert.ok(result.stdout,action+' printed nothing: '+result.stderr);
  const value=JSON.parse(result.stdout);
  return value.error?.code?{exit:result.status,problem:value.error.code}:{exit:result.status,value};
}
function node(root,args,apply=true){
  const result=run(process.execPath,[nodeCli,'-C',root,'peer',...args,...(apply?['--apply']:[])]);
  if(result.stdout)return {exit:result.status,value:JSON.parse(result.stdout)};
  return {exit:result.status,problem:result.stderr.trim()||'no output'};
}
const paths=ctx=>({log:ctx.log,shared_files:ctx.shared});
const hosts={
  standalone:{
    refused:1,waiting:0,
    init:(root,device,collection)=>native('init',root,{device,collection,attachments:true}),
    plain:(root,device,collection)=>native('init',root,{device,collection}),
    start:(ctx,root)=>native('sync',root,{...paths(ctx),create:true}),
    join:(ctx,root,device)=>native('join',root,{device,attachments:true,...paths(ctx)}),
    sync:(ctx,root)=>native('sync',root,paths(ctx)),
    capture:(ctx,root)=>native('capture',root),
    status:root=>native('view',root,undefined,false),
    repair:(ctx,root,{create,apply=false}={})=>
      native('repair',root,{...paths(ctx),...(create?{create:true}:{})},apply),
  },
  wasm:{
    refused:2,waiting:1,
    init:(root,device,collection)=>node(root,['init',collection,device,'--attachments']),
    plain:(root,device,collection)=>node(root,['init',collection,device]),
    start:(ctx,root)=>node(root,['sync',ctx.log,'--shared-files',ctx.shared,'--create-only']),
    join(ctx,root,device){
      fs.mkdirSync(root,{recursive:true});
      return node(root,['join',ctx.log,device,'--attachments','--shared-files',ctx.shared]);
    },
    sync:(ctx,root)=>node(root,['sync',ctx.log,'--shared-files',ctx.shared]),
    capture:(ctx,root)=>node(root,['capture']),
    status:root=>node(root,['status'],false),
    repair:(ctx,root,{create,apply=false}={})=>
      node(root,['repair',ctx.log,'--shared-files',ctx.shared,...(create?['--create-only']:[])],apply),
  },
};
function done(result,exit=0){
  assert.equal(result.problem,undefined,'refused: '+result.problem);
  assert.equal(result.exit,exit,JSON.stringify(result.value));
  return result.value;
}

function rows(path){
  const db=new DatabaseSync(path,{readOnly:true});
  try{return new Map(db.prepare('SELECT revision,content FROM mdb_file_bytes').all()
    .map(({revision,content})=>[revision,Buffer.from(content)]));}
  finally{db.close();}
}
function edit(path,work){
  const db=new DatabaseSync(path);
  try{return work(db);}finally{db.close();}
}
const insert=(path,revision,content)=>edit(path,db=>
  db.prepare('INSERT INTO mdb_file_bytes VALUES(?,?)').run(revision,content));
const damage=(path,revision,content)=>edit(path,db=>
  assert.equal(db.prepare('UPDATE mdb_file_bytes SET content=? WHERE revision=?').run(content,revision).changes,1));
const lose=(path,...list)=>edit(path,db=>{
  for(const bytes of list)assert.equal(db.prepare('DELETE FROM mdb_file_bytes WHERE revision=?').run(digest(bytes)).changes,1);
});
const holds=(path,list)=>{
  const found=rows(path);
  assert.deepEqual([...found.keys()].sort(),list.map(digest).sort());
  for(const bytes of list)assert.deepEqual(found.get(digest(bytes)),bytes);
};
// Names, modes, inodes, times and contents. A host rewrites its lock file.
function snapshot(root,skip=[]){
  const out={};
  const walk=(dir,prefix)=>{
    for(const name of fs.readdirSync(dir).sort()){
      const full=join(dir,name),path=prefix+name,info=fs.lstatSync(full,{bigint:true});
      if(skip.includes(full)||/(^|\/)\.mdbase\/host\.lock$/.test(path))continue;
      if(info.isDirectory()){out[path]='directory '+info.mode;walk(full,path+'/');continue;}
      const data=info.isSymbolicLink()?fs.readlinkSync(full):digest(fs.readFileSync(full));
      out[path]=[info.mode,info.ino,info.size,info.mtimeNs,data].join(' ');
    }
  };
  walk(root,'');
  return out;
}

function site(t){
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','mixed-repair-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {home,a:join(home,'camp'),b:join(home,'desk'),c:join(home,'late'),
    log:join(home,'log.sqlite'),shared:join(home,'files.sqlite')};
}
// `a` wrote the whole history and holds every version. `b` joined at the
// start and never came back. `c` joined last, so it has the current bytes
// of the exact log, but neither the replaced nor the deleted one.
function trip(t,maker){
  const ctx=site(t),{a,b,c}=ctx,host=hosts[maker];
  put(a,source,'Start\n');put(a,photo,before);put(a,'Copy.jpg',before);put(a,empty,none);
  done(host.init(a,'camp','Hike'));
  done(host.start(ctx,a));
  done(host.join(ctx,b,'desk'));
  const send=()=>done(host.sync(ctx,a)).head??assert.fail('no head');
  put(a,photo,newer);put(a,old,removed);send();
  fs.copyFileSync(ctx.log,join(ctx.home,'early.sqlite'));
  fs.unlinkSync(join(a,old));put(a,source,'Second note\n');send();
  put(a,photo,latest);send();
  done(host.join(ctx,c,'late'));
  ctx.head=logHead(ctx);
  assert.equal(ctx.head.seq,3);
  return ctx;
}
function logHead(ctx){
  const state=JSON.parse(run(process.execPath,[nodeCli,'peer','log',ctx.log]).stdout);
  return {seq:state.entries.length,hash:state.entries.at(-1).hash};
}
async function backup(ctx){
  const result=spawnSync(local,['peer','backup',ctx.log,JSON.stringify({files:ctx.shared})],{maxBuffer:64*1024*1024});
  assert.ifError(result.error);
  if(result.status!==0)return JSON.parse(result.stderr).error.code;
  return openBackup(engine,result.stdout);
}
async function backedUp(ctx,list){
  const saved=await backup(ctx);
  assert.equal(typeof saved,'object',String(saved));
  assert.deepEqual(saved.attachments.map(row=>({...row})).sort(byRevision),refs(list));
  for(const bytes of list)assert.deepEqual(Buffer.from(saved.get(digest(bytes))),bytes);
}

// Counts describe the store before the command. `complete` describes it after.
function expectReport(ctx,value,{applied,present=[],recoverable=[],unavailable=[]}){
  const {valid,collection,required}=value;
  const restored=applied?recoverable:[],complete=applied?!unavailable.length:!recoverable.length&&!unavailable.length;
  assert.deepEqual({valid,applied:value.applied,collection,head:value.head,required,present:value.present,
    recoverable:[...value.recoverable].sort(byRevision),unavailable:[...value.unavailable].sort(byRevision),
    restored:value.restored,complete:value.complete},
  {valid:!applied||complete,applied,collection:'Hike',head:ctx.head,
    required:total([...present,...recoverable,...unavailable]),present:total(present),
    recoverable:refs(recoverable),unavailable:refs(unavailable),restored:total(restored),complete});
}
// Preview, then apply. Neither may change anything but the shared store.
function repair(ctx,name,root,expected,options={}){
  const everything=snapshot(ctx.home);
  expectReport(ctx,done(hosts[name].repair(ctx,root,options)),{...expected,applied:false});
  assert.deepEqual(snapshot(ctx.home),everything,'a preview changed something');
  const rest=snapshot(ctx.home,[ctx.shared]);
  const partial=!!expected.unavailable?.length;
  const answer=done(hosts[name].repair(ctx,root,{...options,apply:true}),partial?1:0);
  expectReport(ctx,answer,{...expected,applied:true});
  assert.deepEqual(snapshot(ctx.home,[ctx.shared]),rest,'a repair changed more than the shared files');
  return answer;
}
// Any refusal looks alike from outside, even "no such command". So first
// show that the same fixture works, then make the one change under test.
function works(ctx,name,root,options){
  const value=done(hosts[name].repair(ctx,root,options));
  assert.equal(value.valid,true);
  assert.ok(value.recoverable.length,'the control has nothing to restore');
}
function refuses(ctx,name,root,problem,{label='',...options}={}){
  for(const apply of [false,true]){
    const prior=snapshot(ctx.home);
    const result=hosts[name].repair(ctx,root,{...options,apply});
    const about=[label,apply?'apply':'preview',result.problem??JSON.stringify(result.value)].join(' ');
    assert.ok(result.problem,about);
    assert.equal(result.exit,hosts[name].refused,about);
    assert.doesNotMatch(result.problem,/Unknown peer operation/,about);
    assert.match(result.problem,problem,about);
    assert.deepEqual(snapshot(ctx.home),prior,about);
  }
}
const missingStore=/missing|file_store_required/i;
const existingStore=/exist|fresh/i;
const damaged=/mismatch|does not match|corrupt|damaged/i;
const wrongHistory=/diverged|stale|fork/i;
const unsafePath=/unsafe|invalid_path|overlapping|separate|outside|inside|managed|exist|fresh|\.sqlite/i;
const wrongStore=/wrong_store|dedicated|unrelated|none of the attachments|missing/i;

for(const [maker,name] of [['wasm','standalone'],['standalone','wasm']]){
  const other=maker;
  const title=text=>name+' '+text;

  test('guard: '+maker+' fixtures hold the full, current and initial versions',async t=>{
    const ctx=trip(t,maker);
    holds(ctx.shared,history);
    holds(privateFiles(ctx.a),history);
    holds(privateFiles(ctx.b),[before,none]);
    holds(privateFiles(ctx.c),[before,none,latest]);
    await backedUp(ctx,history);
    lose(ctx.shared,newer);
    assert.equal(await backup(ctx),'file_missing');
  });

  test(title('repair rebuilds a missing store with every logged version, then real peers use it'),async t=>{
    const ctx=trip(t,maker),{a,b}=ctx;
    fs.unlinkSync(ctx.shared);
    refuses(ctx,name,a,missingStore,{label:'without create'});
    assert.equal(fs.existsSync(ctx.shared),false);
    repair(ctx,name,a,{recoverable:history},{create:true});
    assert.equal(fs.statSync(ctx.shared).mode&0o077,0);
    holds(ctx.shared,history);
    await backedUp(ctx,history);
    refuses(ctx,name,a,existingStore,{label:'create again',create:true});
    // Nothing is left to do. A repeat is a complete success.
    repair(ctx,name,a,{present:history});
    done(hosts[other].sync(ctx,b));
    assert.deepEqual(read(b,photo),latest);
    assert.equal(has(b,old),false);
    const fresh=join(ctx.home,'fresh');
    done(hosts[other].join(ctx,fresh,'fresh'));
    assert.deepEqual(read(fresh,photo),latest);
    put(fresh,'New.bin',loose);
    done(hosts[other].sync(ctx,fresh));
    done(hosts[name].sync(ctx,a));
    assert.deepEqual(read(a,'New.bin'),loose);
    await backedUp(ctx,[...history,loose]);
  });

  test(title('repair fills an empty dedicated store without create'),async t=>{
    const ctx=trip(t,maker);
    fs.unlinkSync(ctx.shared);
    new SQLiteFileStore(ctx.shared).close();
    refuses(ctx,name,ctx.a,existingStore,{label:'create over an empty store',create:true});
    repair(ctx,name,ctx.a,{recoverable:history});
    holds(ctx.shared,history);
    await backedUp(ctx,history);
  });

  test(title('repair adds only the missing rows and keeps an unlogged upload'),async t=>{
    const ctx=trip(t,maker);
    lose(ctx.shared,newer,removed,none);
    // An upload whose log append never happened is normal in this store.
    insert(ctx.shared,digest(stray),stray);
    repair(ctx,name,ctx.a,{present:[before,latest],recoverable:[newer,removed,none]});
    holds(ctx.shared,[...history,stray]);
    await backedUp(ctx,history);
  });

  test(title('repair restores what a late joiner has and names the rest for another device'),async t=>{
    const ctx=trip(t,maker);
    fs.unlinkSync(ctx.shared);
    const mine=[before,none,latest],rest=[newer,removed];
    repair(ctx,name,ctx.c,{recoverable:mine,unavailable:rest},{create:true});
    holds(ctx.shared,mine);
    assert.equal(await backup(ctx),'file_missing');
    repair(ctx,name,ctx.c,{present:mine,unavailable:rest});
    holds(ctx.shared,mine);
    // The other host finishes from the device that has them.
    repair(ctx,other,ctx.a,{present:mine,recoverable:rest});
    await backedUp(ctx,history);
  });

  test(title('repair from a device behind the log uses its confirmed prefix, never a matching draft'),t=>{
    const ctx=trip(t,maker),{b}=ctx;
    // These drafts have the bytes of later entries that b has not read.
    put(b,photo,latest);
    assert.equal(done(hosts[maker].capture(ctx,b)).pending,1);
    put(b,'Again.jpg',newer);
    holds(privateFiles(b),[before,none,latest]);
    fs.unlinkSync(ctx.shared);
    repair(ctx,name,b,{recoverable:[before,none],unavailable:[newer,removed,latest]},{create:true});
    holds(ctx.shared,[before,none]);
    assert.deepEqual(read(b,photo),latest);
  });

  test(title('repair leaves pending, rejected, unsaved and unknown bytes private'),t=>{
    const ctx=trip(t,maker),{a,c}=ctx;
    put(c,photo,draft);put(c,source,'A private draft\n');
    done(hosts[maker].capture(ctx,c));
    put(a,photo,removed);
    done(hosts[maker].sync(ctx,a));
    ctx.head=logHead(ctx);
    const lost=hosts[maker].sync(ctx,c);
    assert.equal(lost.value?.held.length,1,JSON.stringify(lost));
    put(a,'Pending.bin',draft);
    assert.equal(done(hosts[maker].capture(ctx,a)).pending,1);
    for(const root of [a,c]){
      put(root,'Loose.bin',loose);
      insert(privateFiles(root),digest(stray),stray);
    }
    fs.unlinkSync(ctx.shared);
    // c read the logged replacement during the sync that rejected its draft.
    const mine=[...rows(privateFiles(c)).values()].filter(bytes=>history.some(item=>item.equals(bytes)));
    assert.ok(mine.some(bytes=>bytes.equals(removed)));
    const rest=history.filter(item=>!mine.some(bytes=>bytes.equals(item)));
    repair(ctx,name,c,{recoverable:mine,unavailable:rest},{create:true});
    holds(ctx.shared,mine);
    repair(ctx,name,a,{present:mine,recoverable:rest});
    holds(ctx.shared,history);
    const {held}=hosts[maker].status(c).value;
    assert.equal(held.length,1);
    assert.deepEqual(read(c,photo),draft);
    assert.equal(hosts[maker].status(a).value.pending,1);
  });

  test(title('repair refuses damaged rows on either side without restoring the sound ones'),t=>{
    const ctx=trip(t,maker),{a}=ctx;
    lose(ctx.shared,newer,removed);
    works(ctx,name,a);
    const flipped=Buffer.from(latest);flipped[0]^=1;
    for(const [label,file,good] of [['shared',ctx.shared,latest],['private',privateFiles(a),newer]]){
      const same=Buffer.from(good);same[0]^=1;
      for(const [kind,bad] of [['contents',same],['length',good.subarray(1)]]){
        damage(file,digest(good),bad);
        refuses(ctx,name,a,damaged,{label:label+' '+kind});
        damage(file,digest(good),good);
      }
    }
    repair(ctx,name,a,{present:[before,none,latest],recoverable:[newer,removed]});
  });

  test(title('repair refuses another collection, an older log and a fork'),t=>{
    const ctx=trip(t,maker),{home,a}=ctx;
    const early=join(home,'early.sqlite'),fork={...ctx,log:join(home,'fork.sqlite'),shared:join(home,'fork-files.sqlite')};
    fs.copyFileSync(early,fork.log);
    fs.copyFileSync(ctx.shared,fork.shared);
    const d=join(home,'fork');
    done(hosts[maker].join(fork,d,'fork'));
    for(let i=0;i<4;i++){put(d,source,'Fork '+i+'\n');done(hosts[maker].sync(fork,d));}
    assert.ok(logHead(fork).seq>ctx.head.seq);
    const foreign={...ctx,log:join(home,'other.sqlite'),shared:join(home,'other-files.sqlite')};
    const e=join(home,'elsewhere');
    put(e,source,'Start\n');put(e,photo,before);
    done(hosts[maker].init(e,'camp','River'));
    done(hosts[maker].start(foreign,e));
    lose(ctx.shared,newer,removed);
    works(ctx,name,a);
    refuses({...ctx,log:foreign.log},name,a,/wrong_collection/,{label:'collection'});
    refuses({...ctx,log:early},name,a,wrongHistory,{label:'older'});
    refuses({...ctx,log:fork.log},name,a,wrongHistory,{label:'fork'});
    refuses({...ctx,log:join(home,'typo.sqlite')},name,a,/missing/i,{label:'no log'});
    const fresh=join(home,'fresh.sqlite');
    refuses({...ctx,log:fork.log,shared:fresh},name,a,wrongHistory,{label:'fork with create',create:true});
    assert.equal(fs.existsSync(fresh),false);
  });

  test(title('repair refuses a store that belongs to something else'),t=>{
    const ctx=trip(t,maker),{home,a}=ctx;
    const unrelated=join(home,'unrelated.sqlite'),app=join(home,'app.sqlite'),blank=join(home,'blank.sqlite');
    const store=new SQLiteFileStore(unrelated);
    store.put(digest(stray),stray);store.close();
    edit(app,db=>db.exec('CREATE TABLE things(name TEXT)'));
    put(home,'blank.sqlite','');
    lose(ctx.shared,newer);
    works(ctx,name,a);
    refuses({...ctx,shared:unrelated},name,a,wrongStore,{label:'unrelated'});
    refuses({...ctx,shared:app},name,a,wrongStore,{label:'another schema'});
    refuses({...ctx,shared:blank},name,a,wrongStore,{label:'zero-byte file'});
    refuses({...ctx,shared:blank},name,a,existingStore,{label:'create over a zero-byte file',create:true});
  });

  test(title('repair refuses aliases, sidecars and stores inside a checkout'),t=>{
    const ctx=trip(t,maker),{home,a,b,log,shared}=ctx;
    const at=path=>join(home,path);
    fs.symlinkSync(home,at('again'));
    fs.symlinkSync(a,at('inside'));
    fs.symlinkSync(shared,at('link.sqlite'));
    fs.symlinkSync('nowhere',at('dangling.sqlite'));
    fs.symlinkSync(log,at('log-link.sqlite'));
    // Copies, so the pair under test keeps a single link each.
    fs.copyFileSync(shared,at('twin.sqlite'));
    fs.linkSync(at('twin.sqlite'),at('twin-2.sqlite'));
    fs.copyFileSync(shared,at('side.sqlite'));
    fs.symlinkSync('nowhere',at('side.sqlite-wal'));
    put(home,'stale.sqlite-journal','left over');
    lose(shared,newer);
    works(ctx,name,a);
    for(const [label,path] of [
      ['the log',log],
      ['the log by another spelling',home+'/desk/../log.sqlite'],
      ['the log through a directory link',at('again/log.sqlite')],
      ['a symlink',at('link.sqlite')],
      ['a hard link',at('twin.sqlite')],
      ['a linked sidecar',at('side.sqlite')],
      ['its own private store',privateFiles(a)],
      ['the private store of another device',privateFiles(b)],
    ])refuses({...ctx,shared:path},name,a,unsafePath,{label});
    refuses({...ctx,log:at('log-link.sqlite')},name,a,unsafePath,{label:'a linked log'});
    works({...ctx,shared:at('new.sqlite')},name,a,{create:true});
    for(const [label,path] of [
      ['a log sidecar',log+'-wal'],
      ['a dangling symlink',at('dangling.sqlite')],
      ['inside the checkout',join(a,'files.sqlite')],
      ['inside the checkout through a link',at('inside/files.sqlite')],
      ['a leftover journal',at('stale.sqlite')],
    ])refuses({...ctx,shared:path},name,a,unsafePath,{label,create:true});
  });

  test(title('repair refuses a checkout that does not track attachments'),t=>{
    const ctx=trip(t,maker),plain=join(ctx.home,'plain');
    put(plain,source,'Start\n');
    done(hosts[maker].plain(plain,'plain','Hike'));
    lose(ctx.shared,newer);
    works(ctx,name,ctx.a);
    refuses(ctx,name,plain,/attachments|diverged/i);
  });

  // b reads three new entries, but some of the bytes are gone.
  function wait(t){
    const ctx=trip(t,maker),{a,b}=ctx;
    put(a,'New.bin',loose);put(a,'Also new.bin',loose);
    done(hosts[maker].sync(ctx,a));
    ctx.head=logHead(ctx);
    lose(ctx.shared,latest,loose);
    const report=hosts[name].sync(ctx,b);
    assert.notEqual(report.exit,0);
    assert.match(report.problem??report.value.error,/file_missing/);
    return ctx;
  }
  const absent=[['Also new.bin',loose],[photo,latest],['New.bin',loose]]
    .map(([path,bytes])=>({path,revision:digest(bytes),size:bytes.length}));

  test('guard: '+name+' keeps the previous folder while bytes are missing',t=>{
    const {b}=wait(t);
    assert.deepEqual(read(b,photo),before);
    assert.equal(String(read(b,source)),'Start\n');
    assert.equal(has(b,'New.bin'),false);
  });

  test(title('status names the missing files without recovering the folder'),t=>{
    const ctx=wait(t),{b}=ctx;
    const prior=snapshot(ctx.home);
    for(const reader of [name,other]){
      const value=done(hosts[reader].status(b),hosts[reader].waiting);
      assert.deepEqual([...value.missing].sort(),absent.map(row=>row.path).sort(),reader);
      const byPath=(x,y)=>x.path<y.path?-1:1;
      assert.deepEqual([...value.missing_files].sort(byPath),[...absent].sort(byPath),reader);
      assert.deepEqual([value.head.seq,value.head.hash],[ctx.head.seq,ctx.head.hash],reader);
      assert.deepEqual([value.dirty,value.held],[[],[]],reader);
      assert.deepEqual(snapshot(ctx.home),prior,reader+' status changed something');
    }
  });

  test(title('repair unblocks a waiting device, which cannot supply the bytes it lacks'),async t=>{
    const ctx=wait(t),{a,b}=ctx;
    const all=[...history,loose];
    lose(ctx.shared,none);
    const kept=[before,newer,removed];
    repair(ctx,name,b,{present:kept,recoverable:[none],unavailable:[latest,loose]});
    repair(ctx,name,a,{present:[...kept,none],recoverable:[latest,loose]});
    done(hosts[name].sync(ctx,b));
    assert.deepEqual(read(b,photo),latest);
    assert.deepEqual(read(b,'New.bin'),loose);
    assert.equal(String(read(b,source)),'Second note\n');
    for(const reader of [name,other])assert.deepEqual(done(hosts[reader].status(b)).missing,[]);
    await backedUp(ctx,all);
  });
}

// Only one pathname. A second unchanged file would let a check against
// the current checkout accidentally recognize the partially repaired store.
function versions(t){
  const ctx=site(t),{a,b,c}=ctx,host=hosts.standalone;
  put(a,photo,before);
  done(host.init(a,'camp','Hike'));
  done(host.start(ctx,a));
  put(a,photo,newer);
  done(host.sync(ctx,a));
  done(host.join(ctx,b,'desk'));
  put(a,photo,latest);
  ctx.head=done(host.sync(ctx,a)).head;
  done(host.join(ctx,c,'late'));
  holds(privateFiles(b),[newer]);
  holds(privateFiles(c),[latest]);
  return ctx;
}
for(const name of ['standalone','wasm']){
  const host=hosts[name];
  test(name+' partial repair with only the latest version can update a device one version behind',t=>{
    const ctx=versions(t);
    fs.unlinkSync(ctx.shared);
    const tool=name==='standalone'?hosts.wasm:hosts.standalone;
    const repaired=done(tool.repair(ctx,ctx.c,{create:true,apply:true}),1);
    assert.equal(repaired.complete,false);
    assert.deepEqual(repaired.restored,total([latest]));
    holds(ctx.shared,[latest]);
    assert.deepEqual(done(host.sync(ctx,ctx.b)).head,ctx.head);
    assert.deepEqual(read(ctx.b,photo),latest);
    holds(ctx.shared,[latest]);
  });
}
test('partial repair with only a replaced version allows a waiting join and a note publication',t=>{
  const ctx=versions(t),{a,b,home,shared}=ctx,host=hosts.wasm;
  fs.unlinkSync(shared);
  const repaired=done(host.repair(ctx,b,{create:true,apply:true}),1);
  assert.equal(repaired.complete,false);
  holds(shared,[newer]);
  // The match is neither a live file nor a file in the initial seed.
  const visitor=join(home,'visitor');
  const waiting=done(host.join(ctx,visitor,'visitor'),1);
  assert.equal(waiting.error,'file_missing');
  assert.deepEqual(waiting.missing,[photo]);
  assert.equal(has(visitor,photo),false);
  // A waiting device must not bypass the guard by having missing files.
  const wrong=join(home,'wrong.sqlite'),other=new SQLiteFileStore(wrong);
  try{other.put(digest(loose),loose);}finally{other.close();}
  const refused=host.sync({...ctx,shared:wrong},visitor);
  assert.equal(refused.exit,host.refused);
  assert.match(refused.problem,wrongStore);
  holds(wrong,[loose]);
  put(a,source,'Desk map\n');
  const peer=done(host.sync(ctx,a));
  assert.equal(peer.head.seq,ctx.head.seq+1);
  holds(shared,[newer]);
  done(hosts.standalone.repair(ctx,a,{apply:true}));
  assert.deepEqual(done(host.sync(ctx,visitor)).head,peer.head);
  assert.deepEqual(read(visitor,photo),latest);
  assert.equal(String(read(visitor,source)),'Desk map\n');
});
test('a log of deleted files still rules out a store full of unrelated bytes',t=>{
  const ctx=versions(t),{a,home}=ctx,host=hosts.wasm;
  fs.unlinkSync(join(a,photo));
  done(hosts.standalone.sync(ctx,a));
  const wrong=join(home,'other.sqlite'),other=new SQLiteFileStore(wrong);
  try{other.put(digest(loose),loose);}finally{other.close();}
  const visitor=join(home,'visitor');
  const result=host.join({...ctx,shared:wrong},visitor,'visitor');
  assert.equal(result.exit,host.refused);
  assert.match(result.problem,wrongStore);
  assert.equal(has(visitor,'.mdbase'),false);
  holds(wrong,[loose]);
  assert.deepEqual(done(host.join(ctx,visitor,'visitor')).attachments,{});
});

for(const name of ['standalone','wasm']){
  test(name+' does not publish into an unrelated store or the private copy of another device',t=>{
    const ctx=versions(t),{a,b,home}=ctx,host=hosts[name];
    const wrong=join(home,'other.sqlite'),other=new SQLiteFileStore(wrong);
    try{other.put(digest(loose),loose);}finally{other.close();}
    put(b,photo,draft);
    for(const [shared,problem] of [[wrong,wrongStore],[privateFiles(a),unsafePath]]){
      const attempt={...ctx,shared};
      const prior=rows(shared);
      const target=join(home,'visitor');
      fs.mkdirSync(target,{recursive:true});
      for(const refused of [host.join(attempt,target,'visitor'),host.sync(attempt,b)]){
        assert.equal(refused.exit,host.refused);
        assert.match(refused.problem,problem);
      }
      assert.equal(has(target,'.mdbase'),false);
      assert.deepEqual(rows(shared),prior);
      assert.deepEqual(logHead(ctx),ctx.head);
      assert.deepEqual(read(b,photo),draft);
      assert.deepEqual(done(host.status(b)).dirty,[photo]);
    }
  });
}

const probe=process.env.MDBASE_PEER_PROBE||'build/host-probe';
function repairCommand(driver,ctx,create){
  if(driver==='standalone')return [probe,['checkout','repair',ctx.a,JSON.stringify({...paths(ctx),create}),'--apply']];
  return [process.execPath,['--no-warnings','test/repair-child.mjs',driver,ctx.a,ctx.log,ctx.shared,create?'create':'extend']];
}
// Force SQLite to spill uncommitted pages to the main file. A death after
// INSERT with all the pages still in memory doesn't test rollback on open.
for(const [driver,other] of [['wasm','standalone'],['standalone','wasm']]){
  test(driver+' spilled repair rolls back on writable open by '+other,t=>{
    const ctx=site(t),{a,b,shared}=ctx,host=hosts.standalone;
    const copies=[1,2,3,4].map(v=>Buffer.alloc(3*512*1024,v));
    put(a,photo,copies[0]);
    done(host.init(a,'camp','Hike'));
    done(host.start(ctx,a));
    for(const bytes of copies.slice(1)){
      put(a,photo,bytes);
      done(host.sync(ctx,a));
    }
    fs.unlinkSync(shared);
    const partial=new SQLiteFileStore(shared);
    try{partial.put(digest(copies[0]),copies[0]);}finally{partial.close();}
    const before=fs.statSync(shared).size;
    const [command,args]=repairCommand(driver,ctx,false);
    const killed=spawnSync(command,args,{encoding:'utf8',timeout:60000,
      env:{...process.env,MDBASE_TEST_KILL_AFTER:'repair-before-commit'}});
    assert.ifError(killed.error);
    assert.equal(killed.signal,'SIGKILL',killed.stdout+' '+killed.stderr);
    assert.ok(fs.statSync(shared+'-journal').size>512,'missing rollback journal');
    assert.ok(fs.statSync(shared).size>before,'the repair never spilled a dirty page');
    // Read-only inspection cannot roll back a hot journal. Do not open
    // another writable handle between the kill and the other host's retry.
    const result=done(hosts[other].repair(ctx,a,{apply:true}));
    assert.equal(result.complete,true);
    assert.deepEqual(result.present,total(copies.slice(0,1)));
    assert.deepEqual(result.restored,total(copies.slice(1)));
    holds(shared,copies);
    assert.equal(edit(shared,db=>db.prepare('PRAGMA integrity_check').get().integrity_check),'ok');
    done(hosts[other].join(ctx,b,'reader'));
    assert.deepEqual(read(b,photo),copies[3]);
  });
}

async function pauseRepair(ctx,driver,create,point,work){
  const [command,args]=repairCommand(driver,ctx,create);
  const child=spawn(command,args,{env:{...process.env,MDBASE_TEST_PAUSE:point},timeout:60000});
  const finished=once(child,'close');
  let errors='';
  child.stderr.on('data',s=>{errors+=s;});
  try{
    const reply=await Promise.race([once(child.stdout,'data').then(([s])=>String(s)),finished.then(()=>errors)]);
    assert.equal(reply,'paused\n',driver+' '+point+' '+reply);
    await work();
    child.stdin.end('x');
    const [code,signal]=await finished;
    assert.equal(signal,null,errors);
    return {code,errors};
  }finally{
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await finished;}
  }
}
for(const driver of ['standalone','wasm','native']){
  const helper=driver==='standalone'?'wasm':'standalone';
  for(const create of [false,true]){
    const phases=['peer-before-object','peer-object','repair-before-commit','repair-commit'];
    if(create)phases.push('repair-before-publish','repair-published');
    test(driver+' interrupted repair of a '+(create?'lost store':'partial store')+' retries with '+helper,async t=>{
      const base=trip(t,'standalone');
      const prior=snapshot(base.a),logBytes=read(base.home,'log.sqlite');
      for(const point of phases){
        const ctx={...base,shared:join(base.home,point+'.sqlite')};
        if(!create){
          fs.copyFileSync(base.shared,ctx.shared);
          lose(ctx.shared,removed,none,newer);
        }
        const [command,args]=repairCommand(driver,ctx,create);
        const result=spawnSync(command,args,{encoding:'utf8',timeout:60000,
          env:{...process.env,MDBASE_TEST_KILL_AFTER:point}});
        assert.ifError(result.error);
        assert.equal(result.signal,'SIGKILL',point+' '+result.stdout+' '+result.stderr);
        const published=!create||point==='repair-published';
        const committed=create?published:point==='repair-commit';
        assert.equal(fs.existsSync(ctx.shared),published,point);
        if(published)assert.equal(fs.statSync(ctx.shared).nlink,1,point);
        const end=done(hosts[helper].repair(ctx,base.a,{create:!published,apply:true}));
        const restored=committed?[]:create?history:[removed,none,newer];
        assert.deepEqual(end.restored,total(restored),point);
        assert.equal(end.complete,true,point);
        holds(ctx.shared,history);
        await backedUp(ctx,history);
        assert.deepEqual(snapshot(base.a),prior,point+' modified the source');
        assert.deepEqual(read(base.home,'log.sqlite'),logBytes,point+' modified the log');
      }
      t.diagnostic(phases.length+' interrupted '+driver+' repairs');
    });
  }
  test(driver+' repair never replaces a competing creator',async t=>{
    const ctx=trip(t,'standalone');
    fs.unlinkSync(ctx.shared);
    let prior;
    const result=await pauseRepair(ctx,driver,true,'repair-before-publish',()=>{
      fs.writeFileSync(ctx.shared,stray,{mode:0o600,flag:'wx'});
      prior=fs.statSync(ctx.shared).ino;
    });
    assert.notEqual(result.code,0,'unexpected publication');
    assert.equal(fs.statSync(ctx.shared).ino,prior);
    assert.deepEqual(fs.readFileSync(ctx.shared),stray);
  });
}

// Reject other databases even when they have no user tables. SQLite
// considers an empty but initialized database valid, so file size alone
// cannot identify a dedicated attachment store.
for(const driver of ['standalone','wasm']){
  test(driver+' repair leaves an unrelated table-free SQLite file alone',t=>{
    const ctx=trip(t,'standalone');
    const path=join(ctx.home,'other.sqlite');
    edit(path,db=>db.exec('PRAGMA user_version=3'));
    assert.ok(fs.statSync(path).size>0);
    refuses({...ctx,shared:path},driver,ctx.a,wrongStore,{label:'no schema'});
  });
  test(driver+' repair of a notes-only history creates an empty store without reading drafts',t=>{
    const ctx=site(t),host=hosts[driver];
    put(ctx.a,source,'Initial\n');
    done(host.init(ctx.a,'empty','Hike'));
    ctx.head=done(host.start(ctx,ctx.a)).head;
    fs.unlinkSync(ctx.shared);
    put(ctx.a,'draft.bin',draft);
    repair(ctx,driver,ctx.a,{},{create:true});
    holds(ctx.shared,[]);
    assert.deepEqual(read(ctx.a,'draft.bin'),draft);
  });
}
