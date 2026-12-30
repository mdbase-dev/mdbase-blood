import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,writeFileSync,readFileSync,readdirSync,statSync,rmSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {loadEngine} from '../lib/node.mjs';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {ReplicaLog} from 'mdbase-blood/replica';

import {checkout,write,killCheckout} from './standalone-checkout.mjs';

const engines={native:await loadEngine('native'),wasm:await loadEngine()};
const script=fileURLToPath(new URL('./journal-child.mjs',import.meta.url));
const initial={'A.md':'start\n','B.md':'to [[A]]\n','D.md':'unneeded\n'};
const options={collection:'test',device:'client'};
const points={
  init:['starting','checkpoint'],
  capture:['capturing','submitted','checkpoint'],
  save:['submitted','projecting','published','backup-0','backup-1','install-1','install-2','backup-3','committed','release-new','retired','checkpoint'],
  recover:['recovery-claimed','recovery-unlink','restore-1'],
};
const kill=(root,cut,action,backend)=>{
  if(backend==='standalone')return killCheckout(root,cut,action,options);
  const proc=spawnSync(process.execPath,['--no-warnings',script,root,cut,'replica',backend,action],{encoding:'utf8',timeout:60000});
  assert.equal(proc.signal,'SIGKILL',[backend,action,cut,proc.error,proc.stderr].join(' '));
};
function checkReader(engine,root){
  const metadata=()=>readdirSync(root,{recursive:true}).sort().map(path=>{
    const {mtimeNs,ctimeNs,size,ino}=statSync(join(root,path),{bigint:true});
    return [path,mtimeNs,ctimeNs,size,ino];
  });
  const before=metadata();
  try{
    const {view}=ReplicaFolder.inspect(engine,root);
    assert.equal(view.dirty.length,0);
    for(const [path,body] of Object.entries(view.visible.files))
      assert.equal(readFileSync(join(root,path),'utf8'),body);
  }catch(error){assert.equal(error.code,'recovery_required',error.stack);}
  assert.deepEqual(metadata(),before);
  if(process.env.MDBASE_TEST_CHECKOUT) {
    try {
      const view=checkout(root,'view');
      assert.deepEqual(view.dirty,[]);
      for(const [path,body] of Object.entries(view.visible.files))assert.equal(readFileSync(join(root,path),'utf8'),body);
    } catch(error) {assert.equal(error.code,'recovery_required',error.stack);}
    assert.deepEqual(metadata(),before);
  }
}
const folder=()=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','peer-folder-interrupt-'));
  for(const [path,bytes] of Object.entries(initial))writeFileSync(join(root,path),bytes);
  return root;
};

const pairs=process.env.MDBASE_TEST_CHECKOUT
  ? [['standalone','wasm'],['native','standalone'],['standalone','native'],['wasm','standalone']]
  : [['native','wasm'],['wasm','native']];
for(const [writer,reader] of pairs){
  for(const [action,cuts] of Object.entries(points))test(writer+' interrupted '+action+' recovers on '+reader,async t=>{
    for(const point of cuts){
      const root=folder();
      let opened;
      try{
        const file=path=>join(root,path);
        const engine=engines[reader]??engines[writer];
        const other=engines[writer]??engines[reader];
        let records;
        if(action!=='init'){
          const start=ReplicaFolder.create(engine,root,options);
          records=start.initial.ids;
          start.close();
        }
        if(action==='capture'){
          renameSync(file('A.md'),file('C.md'));
          writeFileSync(file('C.md'),'new\n');
          writeFileSync(file('B.md'),'outside\n');
          unlinkSync(file('D.md'));
        }
        if(action==='recover')kill(root,'install-2','save',writer);
        kill(root,point,action,writer);
        checkReader(engine,root);
        if(reader==='standalone') {
          const report=write(root,'recover');
          assert.deepEqual(report.dirty,[]);
          assert.equal(report.pending,action==='init'?0:1);
          assert.equal(existsSync(file('.mdbase-blood-txn')),false);
        }
        opened=ReplicaFolder.open(engine,root);
        const view=opened.view();
        assert.equal(existsSync(file('.mdbase-blood-txn')),false);
        assert.deepEqual(view.dirty,[]);
        assert.deepEqual(view.held,[]);
        assert.equal(view.pending,action==='init'?0:1);
        if(action==='init')assert.deepEqual(view.visible.files,initial);
        else{
          const id=path=>Object.keys(records).find(key=>records[key]===path);
          assert.equal(view.visible.ids[id('A.md')],'C.md');
          assert.equal(view.visible.ids[id('B.md')],'B.md');
          assert.equal(view.visible.ids[id('D.md')],undefined);
          assert.equal(view.visible.tombstones[id('D.md')].document,'unneeded\n');
          const expected=action==='capture'?{'B.md':'outside\n','C.md':'new\n'}:{'B.md':'to [[C]]\n','C.md':'start\n'};
          assert.deepEqual(view.visible.files,expected);
          assert.equal(existsSync(file('A.md'))||existsSync(file('D.md')),false);
          for(const [name,text] of Object.entries(expected))assert.equal(readFileSync(file(name),'utf8'),text);
          const log=new ReplicaLog(other,{collection:'test',initial:opened.initial});
          await opened.sync(log);
          assert.equal(log.head.seq,1);
          assert.equal(opened.pending,0);
          assert.deepEqual(log.view().visible.files,expected);
          opened.close();
          opened=ReplicaFolder.open(other,root);
          assert.equal(opened.capture(),undefined);
          assert.deepEqual(opened.head,log.head);
        }
      } finally {opened?.close();rmSync(root,{recursive:true,force:true});}
    }
    t.diagnostic((action==='recover'?2:1)*cuts.length+' process interruptions checked during '+action);
  });
}
test('an ambiguous file after an interrupted projection is preserved for review',()=>{
  const root=folder();
  const file=path=>join(root,path);
  try{
    ReplicaFolder.create(engines.native,root,options).close();
    kill(root,'projecting','save','wasm');
    writeFileSync(file('B.md'),'later outside edit\n');
    if(process.env.MDBASE_TEST_CHECKOUT) assert.throws(()=>write(root,'recover'),{code:'ambiguous_checkout'});
    assert.throws(()=>ReplicaFolder.open(engines.native,root),{code:'ambiguous_checkout'});
    assert.equal(readFileSync(file('B.md'),'utf8'),'later outside edit\n');
    assert.equal(readFileSync(file('A.md'),'utf8'),'start\n');
    assert.ok(!existsSync(file('C.md')));
    writeFileSync(file('B.md'),initial['B.md']);
    const peer=ReplicaFolder.open(engines.wasm,root);
    try{assert.equal(readFileSync(file('B.md'),'utf8'),'to [[C]]\n');}
    finally{peer.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
});
