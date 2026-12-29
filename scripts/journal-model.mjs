// Explore process-exit states of the *actual* local writer and undo code.
// Run as its own process. Only this process's fs imports are instrumented.
// Filesystem calls hit real files. After every namespace, data or mode change,
// save enough state to replay a stop at that point, including hard links.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {join,basename} from 'node:path';
import {loadEngine, openDirectory, recoverDirectory} from '../lib/node.mjs';
import {transaction} from '../lib/files.mjs';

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
const calls = ['openSync','writeFileSync','fchmodSync','mkdirSync','linkSync','renameSync','unlinkSync','rmSync','rmdirSync'];
const real = Object.fromEntries(calls.map(key=>[key,fs[key]]));
const kill = process.kill;
let observe;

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

function capture() {
  const rows = [], identity = new Map();
  function visit(prefix) {
    for (const file of fs.readdirSync(join(root,prefix)).sort()) {
      const path = prefix+file;
      const full = join(root,path);
      const info = fs.lstatSync(full,{bigint:true});
      const mode = Number(info.mode & 0o777n);
      if (info.isDirectory()) {
        rows.push({path,mode,directory:true});
        visit(path+'/');
      } else {
        assert.ok(info.isFile());
        const key = String(info.ino);
        if (!identity.has(key)) identity.set(key,path);
        rows.push({path,mode,first:identity.get(key),links:Number(info.nlink),data:fs.readFileSync(full,'utf8')});
      }
    }
  }
  visit('');
  return rows;
}

function restore(rows) {
  fs.rmSync(root,{recursive:true,force:true});
  fs.mkdirSync(root);
  for (const row of rows) {
    const path = join(root,row.path);
    if (row.directory) fs.mkdirSync(path,{mode:row.mode});
    else if (row.first!==row.path) fs.linkSync(join(root,row.first),path);
    else {
      fs.writeFileSync(path,row.data);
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

function nativeRecovery(rows,preview,expected) {
  const input = rows.map(row=>{
    if (!row.data || !row.path.startsWith(transaction+'/')) return row;
    const name=basename(row.path);
    if (name==='manifest.json' || name==='committed' || /^(recover-|pending-)/.test(name)) {
      const data=JSON.parse(row.data);
      (data.owner??data).pid=exited.pid;
      return {...row,data:JSON.stringify(data)};
    }
    return row;
  });
  restore(input);
  const result=spawnSync(binary,['-C',root,'recover','--apply'],{encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{...preview,applied:true});
  const done=capture();
  assert.ok(!done.some(row=>row.path===transaction));
  assert.deepEqual(finalFiles(done),expected);
  stats.nativeRecoveries++;
}

function run(pattern) {
  stats.scenarios++;
  fs.rmSync(root,{recursive:true,force:true});
  fs.mkdirSync(root);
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
  const queue = new Map();
  const scenarioStart = stats.states;
  function enqueue(rows,committed) {
    const active = rows.some(row=>row.path===transaction);
    if (!active) {
      assert.deepEqual(finalFiles(rows),committed?next:prior,'unlocked partial state in '+pattern);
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
  const plan = openDirectory(engine,root).plan(ops);
  assert.equal(plan.valid,true);
  observe = (key,args)=>{
    if (key==='linkSync' && basename(args[1])==='committed') committed = true;
    enqueue(capture(),committed);
    stats.writerCuts++;
  };
  try { plan.apply(); } finally { observe = undefined; }
  assert.ok(committed);
  assert.deepEqual(finalFiles(capture()),next);

  // Map iteration includes newly discovered states. Explore to a fixed point
  // within the explicit abstraction above, including interruptions of undo.
  for (const cut of queue.values()) {
    assert.ok(queue.size<10000,'state bound exceeded');
    stats.states++;
    if (cut.committed) stats.committed++; else stats.rollbacks++;
    restore(cut.rows);
    const preview = recoverDirectory(engine,root);
    assert.equal(preview.status,cut.committed?'committed':'interrupted');
    for (const step of preview.steps) saw.add(step.action);
    assert.deepEqual(capture(),cut.rows,'preview mutated a journal');
    observe = ()=>{
      enqueue(capture(),cut.committed);
      stats.recoveryCuts++;
    };
    try {
      const result = recoverDirectory(engine,root,{apply:true});
      assert.deepEqual(result,{...preview,applied:true});
    } finally { observe = undefined; }
    const done = capture();
    assert.deepEqual(finalFiles(done),cut.committed?next:prior);
    assert.deepEqual(recoverDirectory(engine,root,{apply:true}),{status:'clean',steps:[],applied:false});
    assert.deepEqual(capture(),done,'recovery should be idempotent');
    nativeRecovery(cut.rows,preview,cut.committed?next:prior);
  }
  console.log(pattern,stats.states-scenarioStart,'active states');
}

try {
  install();
  for (const pattern of ['U','D','C','UDC','UCD','DUC','DCU','CUD','CDU']) run(pattern);
  assert.deepEqual([...saw].sort(),['keep','remove','replace','restore','unchanged']);
  assert.equal(stats.nativeRecoveries,stats.states);
  console.log('Journal process-exit model',JSON.stringify(stats));
} finally {
  observe = undefined;
  Object.assign(fs,real);
  process.kill = kill;
  syncBuiltinESMExports();
  fs.rmSync(dir,{recursive:true,force:true});
}
