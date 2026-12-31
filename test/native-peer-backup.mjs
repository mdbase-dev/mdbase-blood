import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {existsSync,readFileSync,symlinkSync,unlinkSync} from 'node:fs';
import {peerFolder} from './editor/peer-cli.mjs';
import {wasmEngine} from 'mdbase-blood/node';
import {openBackup} from '../lib/backup.mjs';

const engine=await wasmEngine(readFileSync('build/mdbase.wasm'));
const before=Uint8Array.of(0,255,233,0,1,0);
const after=Uint8Array.of(4,0,222,192,0,17,33);
const log='source',files='objects',device='field',path='Old 📸.jpg';
function fixture(t){
  const {call,write,root}=peerFolder(t);
  write('init',log,{collection:'Creek',initial:{files:{'Walk.md':'![Photo]('+path+')\n'}}});
  const first=call('backup',log);
  write('join',device,{log,device});
  const doc={path,files:'local',file_id:'image'};
  const upload=write('put-file',device,{...doc,id:'photo-1'},before);
  const sync=()=>write('sync',device,{log,files:doc.files,shared_files:files});
  sync();
  const second=call('backup',log,{files});
  write('put-file',device,{...doc,id:'photo-2',if_revision:upload.revision},after);
  write('submit',device,{id:'text',mutation:{ops:[{op:'create',id:'text',path:'Camp.md',body:'Sit\n'}]}});
  sync();
  const third=call('backup',log,{files});
  const restore=(input,options={},args={})=>call('restore','destination',{files:'restored',...options},{input,...args});
  const snapshot=()=>call('backup','destination',{files:'restored'});
  return {call,write,root,first,second,third,restore,snapshot};
}
test('restore a prefix, compare paths and keep both the live and past attachment bytes',async t=>{
  const {call,root,first,second,third,restore,snapshot}=fixture(t);
  const old=await openBackup(engine,second),current=await openBackup(engine,third);
  assert.equal(current.attachments.length,2);
  assert.deepEqual(current.get(old.attachments[0].revision),before);
  assert.deepEqual(current.get(current.attachments.find(a=>a.revision!==old.attachments[0].revision).revision),after);
  const plan=restore(second);
  assert.equal(plan.applied,false);
  assert.deepEqual(plan.review,{from:null,to:old.head});
  assert.equal(plan.bytes,before.length);
  assert.equal(existsSync(join(root,'destination')),false);
  assert.equal(existsSync(join(root,'restored')),false);
  const result=restore(second,{review:plan.review},{apply:true});
  assert.deepEqual(result.stored,{count:1,bytes:before.length});
  assert.deepEqual(result.head,old.head);
  assert.deepEqual(snapshot(),second);
  const preview=restore(third);
  assert.deepEqual(preview.review,{from:old.head,to:current.head});
  assert.deepEqual(preview.changes,[{path:'Camp.md',kind:'Added'},{path,kind:'Changed'}]);
  assert.equal(preview.added,2);
  assert.equal(preview.attachments,2);
  assert.equal(preview.bytes,before.length+after.length);
  assert.deepEqual(snapshot(),second);
  const full=restore(third,{review:preview.review},{apply:true});
  assert.deepEqual(full.head,current.head);
  assert.deepEqual(full.stored,{count:1,bytes:after.length});
  assert.deepEqual(snapshot(),third);
  assert.equal(restore(third,{review:preview.review},{apply:true}).added,0);
  restore(first,{}, {apply:true,error:'diverged'});
  assert.deepEqual(snapshot(),third);
  unlinkSync(join(root,'restored'));
  call('backup','destination',{files:'restored'},{error:'missing_store'});
  const repaired=restore(third,{review:preview.review},{apply:true});
  assert.equal(repaired.added,0);
  assert.equal(repaired.stored.count,2);
  assert.deepEqual(snapshot(),third);
});

test('refuse damaged backups, unrelated databases and stale reviews before publishing bytes',t=>{
  const {call,root,write,first,second,third,restore,snapshot}=fixture(t);
  const damaged=third.slice();
  damaged[damaged.length-33]^=1;
  restore(damaged,{}, {apply:true,error:'backup_mismatch'});
  damaged.set(createHash('sha256').update(damaged.subarray(0,-32)).digest(),damaged.length-32);
  restore(damaged,{}, {apply:true,error:'content_mismatch'});
  restore(third.subarray(0,13),{}, {apply:true,error:'invalid_backup'});
  call('restore','destination',undefined,{apply:true,input:third,error:'file_store_required'});
  restore(third,{files:'destination-wal'},{apply:true,error:'overlapping_stores'});
  for(const name of ['destination','restored','destination-wal'])assert.equal(existsSync(join(root,name)),false);
  write('init','unrelated',{collection:'Moor'});
  call('restore','unrelated',{files:'restored'},{apply:true,input:third,error:'wrong_collection'});
  call('restore',device,{files:'restored'},{apply:true,input:third,error:'wrong_endpoint'});
  call('backup',device,{files:'local'},{error:'wrong_endpoint'});
  call('restore',files,{files:'restored'},{apply:true,input:third,error:'wrong_store'});
  assert.equal(existsSync(join(root,'restored')),false);
  call('restore','other.db-wal',{files:'restored'},{apply:true,input:third,error:'invalid_path'});
  call('restore','room/.mdbase/blood-replica/peer.sqlite',{files:'restored'},{apply:true,input:third,error:'managed_checkout'});
  assert.equal(existsSync(join(root,'restored')),false);
  assert.equal(existsSync(join(root,'room')),false);
  const initial=restore(third);
  restore(second,{review:initial.review},{apply:true,error:'review_changed'});
  restore(first,{}, {apply:true});
  restore(third,{review:initial.review},{apply:true,error:'review_changed'});
  const plan=restore(third);
  restore(second,{}, {apply:true});
  restore(third,{review:plan.review},{apply:true,error:'review_changed'});
  assert.deepEqual(snapshot(),second);
  symlinkSync('restored',join(root,'alias'));
  restore(third,{files:'alias'},{apply:true,error:'invalid_path'});
  assert.deepEqual(snapshot(),second);
});

test('recover a reviewed restore at every byte, seed, log entry and publication boundary',t=>{
  const {call,first,second,third}=fixture(t);
  const cuts=['before-object','object','before-entry','entry','second-entry','before-state','state','before-commit','commit'];
  for(const prior of [null,second]){
    for(const cut of prior?cuts:[...cuts,'before-seed','seed']){
      const name=(prior?'update-':'init-')+cut,opts={files:name+'.files'};
      if(prior)call('restore',name,opts,{input:prior,apply:true});
      const {review}=call('restore',name,opts,{input:third});
      const apply={input:third,apply:true};
      call('restore',name,{...opts,review},{...apply,cut});
      if(prior)assert.deepEqual(call('backup',name,opts),cut==='commit'?third:second,cut);
      if(cut==='commit')assert.deepEqual(call('backup',name,opts),third);
      const retry=call('restore',name,{...opts,review},apply);
      assert.deepEqual(retry.head,review.to);
      assert.equal(retry.added,cut==='commit'?0:prior?2:3);
      assert.deepEqual(call('backup',name,opts),third);
      call('restore',name,opts,{input:first,apply:true,error:'diverged'});
    }
  }
});

test('an intervening writer wins even after restore preflight has accepted the review',async t=>{
  for(const existing of [false,true]){
    const {root,call,first,second,third,restore}=fixture(t);
    if(existing)restore(first,{}, {apply:true});
    const {review}=restore(third);
    const probe=resolve(process.env.MDBASE_PEER_PROBE||'build/host-probe');
    const child=spawn(probe,['peer','restore','destination',JSON.stringify({files:'restored',review}),'--apply'],
      {cwd:root,timeout:30000,stdio:['pipe','pipe','pipe','pipe'],
        env:{...process.env,MDBASE_TEST_PAUSE:'peer-before-object',MDBASE_TEST_GATE_FD3:'1'}});
    try{
      let out='',err='';
      child.stderr.on('data',chunk=>{err+=chunk;});
      child.stdout.on('data',chunk=>{out+=chunk;});
      const paused=once(child.stdout,'data');
      const done=once(child,'close');
      child.stdin.end(third);
      await Promise.race([paused,done]);
      assert.equal(out,'paused\n',out+err);
      // A second restore uses its own byte store so it can commit while
      // the first process is inside an uncommitted attachment write.
      restore(second,{files:'winner'},{apply:true});
      child.stdio[3].end('++');
      const [code,signal]=await done;
      assert.equal(signal,null,err);
      // The interruption executable reports thrown CliErrors on stderr
      // and returns logical rejections in the normal JSON envelope.
      if(existing){
        assert.equal(code,0,out+err);
        const answer=JSON.parse(out.trim().split('\n').at(-1));
        assert.equal(answer.error.code,'concurrent_modification');
      }else{
        assert.equal(code,98,out+err);
        assert.match(err,/store_exists/);
      }
      assert.deepEqual(call('backup','destination',{files:'winner'}),second);
      // The lost race leaves reusable verified bytes. Re-reviewing
      // permits the later suffix, with no duplicate or lost log entry.
      const retry=restore(third,{review:restore(third).review},{apply:true});
      assert.equal(retry.stored.count,0);
      assert.equal(retry.added,2);
      assert.deepEqual(call('backup','destination',{files:'restored'}),third);
    }finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
  }
});
