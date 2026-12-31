// Explore process-exit states of the *actual* local writer and undo code.
// Run as its own process. Only this process's fs imports are instrumented.
// Filesystem calls hit real files. After every namespace, data or mode change,
// save enough state to replay a stop at that point, including hard links.
// By default this covers ordinary edits (version 2 journals). Use --layout
// for files and directories trading places (version 3), optionally followed
// by the names of some of the layouts below.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {join,basename} from 'node:path';
import {loadEngine, openDirectory, recoverDirectory} from '../lib/node.mjs';
import {transaction} from '../lib/files.mjs';
import {commit} from '../lib/journal.mjs';

const engine = await loadEngine();
const binary = process.env.MDBASE_DEV?'build/dev':'build/mdbase';
// Native recovery's real kill(pid,0) must observe a dead owner. A reaped
// child supplies the PID for these snapshots without modifying the native CLI.
const exited = spawnSync(process.execPath,['-e','']);
assert.equal(exited.status,0);
const dir = fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR || 'build','journal-model-'));
const root = join(dir,'collection');
const stats = {nativeRecoveries:0, scenarios:0, writerCuts:0, recoveryCuts:0, states:0, rollbacks:0, committed:0, clean:0};
const saw = new Set();
const positions = new Set();
const calls = ['openSync','writeFileSync','fchmodSync','mkdirSync','linkSync','renameSync','unlinkSync','rmSync','rmdirSync'];
const real = Object.fromEntries(calls.map(key=>[key,fs[key]]));
const kill = process.kill;
let observe;
// A version 3 manifest names directories by dev:ino, which a restored copy
// cannot keep. Rows always use the identities seen by the original writer.
// These maps relate them to the current copy; undefined means the original.
let actual, original;

function install() {
  for (const key of calls) fs[key] = (...args)=>{
    const value = real[key](...args);
    if (observe && (key!=='openSync' || args[1]==='wx')) {
      const receiver = observe;
      observe = undefined;
      try { receiver(key,args); }
      finally { observe = receiver; }
    }
    return value;
  };
  syncBuiltinESMExports();
  // Each restored cut represents an exited writer or recovery. Real SIGKILL
  // cases in test/journal.test.mjs check the kernel's liveness behavior.
  process.kill = (pid,signal)=>{
    assert.equal(pid,process.pid);
    assert.equal(signal,0);
    throw Object.assign(Error('model owner has exited'),{code:'ESRCH'});
  };
}

// Rewrite the directory identities in a journal manifest or its commit link.
function relabel(path,data,ids) {
  if (!ids || !data || ![transaction+'/manifest.json',transaction+'/committed'].includes(path)) return data;
  const journal = JSON.parse(data);
  if (!journal.directories) return data;
  for (const row of journal.directories) {
    assert.ok(ids.has(row.identity),'unmapped directory '+row.identity);
    row.identity = ids.get(row.identity);
  }
  return JSON.stringify(journal);
}

function capture() {
  const rows = [], identity = new Map();
  function visit(prefix) {
    for (const file of fs.readdirSync(join(root,prefix)).sort()) {
      const path = prefix+file;
      const full = join(root,path);
      const info = fs.lstatSync(full,{bigint:true});
      const mode = Number(info.mode & 0o777n);
      if (info.isDirectory()) {
        const current = info.dev+':'+info.ino;
        // Recovery only moves or removes directories, so all are known.
        const id = original ? original.get(current) : current;
        assert.ok(id,'recovery made a new directory at '+path);
        rows.push({path,mode,directory:true,identity:id});
        visit(path+'/');
      } else {
        assert.ok(info.isFile());
        const key = String(info.ino);
        if (!identity.has(key)) identity.set(key,path);
        rows.push({path,mode,first:identity.get(key),links:Number(info.nlink),data:relabel(path,fs.readFileSync(full,'utf8'),original)});
      }
    }
  }
  visit('');
  return rows;
}

function manifest(rows) {
  const row = rows.find(row=>row.path===transaction+'/manifest.json');
  return row && JSON.parse(row.data);
}

function restore(rows) {
  fs.rmSync(root,{recursive:true,force:true});
  fs.mkdirSync(root);
  actual = new Map();
  for (const row of rows) if (row.directory) {
    const path = join(root,row.path);
    fs.mkdirSync(path);
    fs.chmodSync(path,row.mode);
    const info = fs.lstatSync(path,{bigint:true});
    actual.set(row.identity,info.dev+':'+info.ino);
  }
  // The manifest can still name a directory which cleanup has removed. Give
  // it an identity no directory has, instead of an inode now in use.
  for (const [i,row] of (manifest(rows)?.directories??[]).entries())
    if (!actual.has(row.identity)) actual.set(row.identity,'0:'+i);
  original = new Map([...actual].map(([from,to])=>[to,from]));
  assert.equal(original.size,actual.size);
  for (const row of rows) {
    const path = join(root,row.path);
    if (row.directory) continue;
    if (row.first!==row.path) fs.linkSync(join(root,row.first),path);
    else {
      fs.writeFileSync(path,relabel(row.path,row.data,actual));
      fs.chmodSync(path,row.mode);
    }
  }
  assert.deepEqual(capture(),rows,'a restored cut must keep contents, permissions and hard links');
}

// Abstraction for repeated recovery failures. Keep one representative for
// dead owner histories of length 0, 1 and >=2. Collapse pending random names
// by contents and keep the set of pending stages (opened, filled or linked).
// No live data, pin, backup or commit marker is abstracted.
function keyFor(rows) {
  let claims = 0;
  const pending = new Set();
  const visible = [];
  for (const row of rows) {
    if (row.path.startsWith(transaction+'/recover-')) claims++;
    else if (row.path.startsWith(transaction+'/pending-'))
      pending.add(!row.data?'opened':row.links===2?'linked':'filled');
    else visible.push(row);
  }
  return JSON.stringify([Math.min(claims,2),[...pending].sort(),visible]);
}

function finalFiles(rows) {
  const visible = {};
  for (const file of rows) {
    if (file.directory || file.path.startsWith('.')) continue;
    assert.equal(file.links,1,'leaked live hard link '+file.path);
    visible[file.path] = {data:file.data,mode:file.mode};
  }
  return visible;
}

// Version 3 must also return or install the exact directories.
function finalDirectories(rows) {
  return Object.fromEntries(rows.filter(row=>row.directory && !row.path.startsWith('.'))
    .map(({path,mode,identity})=>[path,{mode,identity}]));
}

// Preview identities belong to one restored copy, so translate them too.
function portable(result) {
  if (!result.directories) return result;
  return {...result,directories:result.directories.map(row=>({...row,identity:original.get(row.identity)}))};
}

function sameResult(actualResult,expected) {
  assert.deepEqual(actualResult,expected);
  if(expected.directories)stats.directoryPreviews++;
}

function exitedOwners(rows) {
  return rows.map(row=>{
    if (!row.data || !row.path.startsWith(transaction+'/')) return row;
    const name=basename(row.path);
    if (name==='manifest.json' || name==='committed' || /^(recover-|pending-)/.test(name)) {
      const data=JSON.parse(row.data);
      (data.owner??data).pid=exited.pid;
      return {...row,data:JSON.stringify(data)};
    }
    return row;
  });
}

function native() {
  return spawnSync(binary,['-C',root,'recover','--apply'],{encoding:'utf8',timeout:10000});
}

function nativeRecovery(rows,preview,check) {
  restore(exitedOwners(rows));
  const result=native();
  assert.equal(result.status,0,result.stderr);
  sameResult(portable(JSON.parse(result.stdout)),{...preview,applied:true});
  const done=capture();
  assert.ok(!done.some(row=>row.path===transaction));
  check(done);
  stats.nativeRecoveries++;
}

function fresh() {
  stats.scenarios++;
  actual = original = undefined;
  fs.rmSync(root,{recursive:true,force:true});
  fs.mkdirSync(root);
}

function run(pattern) {
  fresh();
  const ops = [];
  const prior = {}, next = {};
  function initial(path,data,mode) {
    fs.writeFileSync(join(root,path),data);
    fs.chmodSync(join(root,path),mode);
    prior[path] = {data,mode};
  }
  initial('other.md','Unchanged\n',0o604);
  next['other.md'] = prior['other.md'];
  for (const [i,kind] of [...pattern].entries()) {
    const path = i+(kind==='C'?'/created.md':'.md');
    const data = '---\nvalue: '+i+'\n---\nold\n';
    if (kind!=='C') initial(path,data,0o640);
    if (kind==='U') {
      ops.push({op:'save',path,base:{path,document:data},document:data.replace('old','changed')});
      next[path] = {data:data.replace('old','changed'),mode:0o640};
    } else if (kind==='D') ops.push({op:'delete',path});
    else {
      ops.push({op:'create',path,body:'New 🪴\n'});
      next[path] = {data:'New 🪴\n',mode:0o600};
    }
  }
  const plan = openDirectory(engine,root).plan(ops);
  assert.equal(plan.valid,true);
  explore(pattern,()=>plan.apply(),(rows,committed)=>
    assert.deepEqual(finalFiles(rows),committed?next:prior,'wrong final files in '+pattern));
}

// check(rows,committed) judges any folder without an active journal.
function explore(pattern,write,check) {
  const queue = new Map();
  const scenarioStart = stats.states;
  function enqueue(rows,committed) {
    const active = rows.some(row=>row.path===transaction);
    if (!active) {
      check(rows,committed);
      stats.clean++;
      return;
    }
    const key = keyFor(rows);
    if (queue.has(key)) {
      assert.equal(queue.get(key).committed,committed);
      return;
    }
    queue.set(key,{rows,committed});
  }

  let committed = false;
  observe = (key,args)=>{
    if (key==='linkSync' && basename(args[1])==='committed') committed = true;
    enqueue(capture(),committed);
    stats.writerCuts++;
  };
  try { write(); } finally { observe = undefined; }
  assert.ok(committed);
  check(capture(),true);

  // Map iteration includes newly discovered states. Explore to a fixed point
  // within the explicit abstraction above, including interruptions of undo.
  for (const cut of queue.values()) {
    assert.ok(queue.size<10000,'state bound exceeded');
    stats.states++;
    if (cut.committed) stats.committed++; else stats.rollbacks++;
    const journal = manifest(cut.rows);
    for (const [i,row] of (journal.directories??[]).entries()) {
      const at = cut.rows.find(item=>item.identity===row.identity)?.path;
      assert.ok([undefined,row.name,transaction+'/'+i+'.dir'].includes(at),'misplaced directory '+at);
      positions.add([cut.committed?'committed':'interrupted',row.original?'old':'new',
        !at?'released':at===row.name?'live':'parked'].join(' '));
    }
    restore(cut.rows);
    const preview = portable(recoverDirectory(engine,root));
    assert.deepEqual(preview.directories,journal.directories);
    assert.equal(preview.status,cut.committed?'committed':'interrupted');
    for (const step of preview.steps) saw.add(step.action);
    assert.deepEqual(capture(),cut.rows,'preview mutated a journal');
    observe = ()=>{
      enqueue(capture(),cut.committed);
      stats.recoveryCuts++;
    };
    try {
      const result = recoverDirectory(engine,root,{apply:true});
      assert.deepEqual(portable(result),{...preview,applied:true});
    } finally { observe = undefined; }
    const done = capture();
    check(done,cut.committed);
    assert.deepEqual(recoverDirectory(engine,root,{apply:true}),{status:'clean',steps:[],applied:false});
    assert.deepEqual(capture(),done,'recovery should be idempotent');
    nativeRecovery(cut.rows,preview,rows=>check(rows,cut.committed));
  }
  console.log(pattern,stats.states-scenarioStart,'active states');
  return queue;
}

// Paths ending in / are directories. Values are [text,mode]; a string on
// the right is written by the transaction. Anything else is left alone.
const keep = {'Other.md':['Unchanged\n',0o604],'near/':0o751,'near/keep.md':['Near\n',0o640]};
const expand = {before:{'near/up':['Was a file\n',0o620]},
  after:{'near/up/leaf.md':'Leaf\n','near/up/deep/more.md':'More\n'},fresh:['near/up','near/up/deep']};
const collapse = {before:{'near/down/':0o750,'near/down/leaf.md':['Old leaf\n',0o644],
  'near/down/deep/':0o711,'near/down/deep/more.md':['Old more\n',0o606]},
  after:{'near/down':'Now a file\n'},fresh:[]};
const layouts = {
  expand,
  collapse,
  // Moving onto a name with identical bytes must still move the mode.
  both:{before:{...expand.before,...collapse.before,'Edit.md':['Was a file\n',0o644]},
    after:{...expand.after,...collapse.after,'Edit.md':'Was a file\n'},fresh:expand.fresh,
    arrivals:[['Edit.md','near/up']]},
  // An empty directory left by an earlier deletion, replaced by a file.
  empty:{before:{'near/gap/':0o710},after:{'near/gap':'Filled\n'},fresh:[]},
};

function runLayout(name) {
  const layout = layouts[name];
  assert.ok(layout,'unknown layout '+name);
  fresh();
  const prior = {}, next = {}, sources = {}, changes = {};
  for (const [path,value] of Object.entries({...keep,...layout.before})) {
    const full = join(root,path);
    if (path.endsWith('/')) {
      fs.mkdirSync(full);
      fs.chmodSync(full,value);
    } else {
      const [data,mode] = value;
      fs.writeFileSync(full,data);
      fs.chmodSync(full,mode);
      prior[path] = {data,mode};
      sources[path] = data;
      if (Object.hasOwn(keep,path)) next[path] = prior[path];
      else if (!Object.hasOwn(layout.after,path)) changes[path] = null;
    }
  }
  const arrivals=new Map(layout.arrivals);
  for (const [path,data] of Object.entries(layout.after)) {
    changes[path] = data;
    next[path] = {data,mode:prior[arrivals.get(path)??path]?.mode ?? 0o600};
  }
  const oldDirectories = finalDirectories(capture());
  let newDirectories;
  const check = (rows,committed)=>{
    assert.deepEqual(finalFiles(rows),committed?next:prior,'wrong final files in '+name);
    assert.deepEqual(finalDirectories(rows),committed?newDirectories:oldDirectories,'wrong final directories in '+name);
  };
  const queue = explore(name,()=>commit(engine,root,sources,changes,()=>sources,undefined,{
    arrivals,
    beforeMarker:()=>{},
    prepared:journal=>{
      assert.equal(journal.version,3);
      // Everything outside the swap must survive with its identity.
      newDirectories = {near:oldDirectories.near};
      for (const row of journal.directories) if (!row.original)
        newDirectories[row.name] = {mode:0o700,identity:row.identity};
      assert.deepEqual(Object.keys(newDirectories).sort(),['near',...layout.fresh].sort());
      assert.deepEqual(journal.directories.filter(row=>row.original).map(row=>row.name).sort(),
        Object.keys(oldDirectories).filter(path=>path!=='near').sort());
      for (const row of journal.directories) if (row.original)
        assert.equal(row.identity,oldDirectories[row.name].identity);
    },
  }),check);
  refusals(name,queue);
}

// Negative controls: neither host may claim or change a journal whose
// directory was replaced, or which has somebody else's file inside.
function refusals(name,queue) {
  const seen = new Set();
  for (const {rows,committed} of queue.values()) {
    const journal = manifest(rows);
    for (const row of journal.directories) {
      const folder = rows.find(item=>item.identity===row.identity);
      if (!folder) continue;
      const parked = folder.path!==row.name;
      const label = [committed,row.name,parked].join();
      if (seen.has(label)) continue;
      seen.add(label);
      refuse(name+' replaced '+row.name,rows,()=>{
        const path = join(root,folder.path), spare = join(root,'.spare');
        // Hold the old inode, so the filesystem cannot hand it out again.
        fs.renameSync(path,spare);
        fs.mkdirSync(path);
        for (const child of fs.readdirSync(spare)) fs.renameSync(join(spare,child),join(path,child));
      });
      // A committed folder is live again, and new files there are welcome.
      // An untouched old folder can also gain files before any move.
      if (parked || (!committed && !row.original))
        refuse(name+' outside file in '+row.name,rows,()=>
          fs.writeFileSync(join(root,folder.path,'outside.md'),'Mine\n'));
    }
  }
}

function refuse(label,rows,interfere) {
  restore(exitedOwners(rows));
  interfere();
  actual = original = undefined;
  const before = capture();
  assert.throws(()=>recoverDirectory(engine,root,{apply:true}),{code:'concurrent_modification'},label);
  assert.deepEqual(capture(),before,label+' was changed by Node');
  const result = native();
  assert.equal(result.signal,null,label);
  assert.notEqual(result.status,0,label+' was accepted by the native host');
  assert.match(result.stderr,/Collection changed|concurrent_modification/,label);
  assert.deepEqual(capture(),before,label+' was changed by the native host');
  stats.refusals++;
}

try {
  install();
  const [mode,...only] = process.argv.slice(2);
  assert.ok(mode===undefined || mode==='--layout','usage: journal-model.mjs [--layout [name ...]]');
  if (mode) {
    Object.assign(stats,{directoryPreviews:0,refusals:0});
    for (const name of only.length?only:Object.keys(layouts)) runLayout(name);
    if (!only.length) assert.deepEqual([...positions].sort(),[
      'committed new live','committed old parked','committed old released',
      'interrupted new live','interrupted new parked','interrupted new released',
      'interrupted old live','interrupted old parked',
    ]);
  } else for (const pattern of ['U','D','C','UDC','UCD','DUC','DCU','CUD','CDU']) run(pattern);
  if (!only.length) assert.deepEqual([...saw].sort(),['keep','remove','replace','restore','unchanged']);
  assert.equal(stats.nativeRecoveries,stats.states);
  if(mode)assert.equal(stats.directoryPreviews,stats.states);
  console.log('Journal process-exit model',JSON.stringify(stats));
} catch (error) {
  // Relate the identities in this copy to the ones the writer recorded.
  if (actual) console.error('Original directory -> restored directory',Object.fromEntries(actual));
  throw error;
} finally {
  observe = undefined;
  Object.assign(fs,real);
  process.kill = kill;
  syncBuiltinESMExports();
  fs.rmSync(dir,{recursive:true,force:true});
}
