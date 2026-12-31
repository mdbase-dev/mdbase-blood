import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {loadEngine} from '../lib/node.mjs';
import {parse} from '../lib/engine.mjs';
import {Replica} from 'mdbase-blood/replica';
import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplicaLog} from 'mdbase-blood/replica-store';
import {checkout,write,submit,binary,killCheckout} from './standalone-checkout.mjs';

const wasm=await loadEngine('wasm'),native=await loadEngine('native');
const collection='ridge',device='camp',settings={collection,device};
const note='---\ntitle: Trip\n---\nOne\nMiddle\nLast\n';
const read=(dir,path)=>fs.readFileSync(join(dir,path),'utf8');
const save=(dir,path,body)=>fs.writeFileSync(join(dir,path),body);
const exists=(dir,path)=>fs.existsSync(join(dir,path));
const open=(t,endpoint)=>{t.after(()=>endpoint.close());return endpoint;};
const create=(id,path,body)=>({op:'create',path,id,body});
const sync=(root,log,options)=>write(root,'sync',{log,...options});
function workspace(t) {
  const home=resolve(fs.mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','native-checkout-')));
  const a=join(home,'camp'),b=join(home,'desk'),log=join(home,'field.sqlite');
  fs.mkdirSync(a);fs.mkdirSync(b);
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  return {home,a,b,log};
}

for(const [label,engine] of [['native',native],['WASM',wasm]]) {
  test(label+' creates a checkout, Blood captures an outside move and both switch hosts after an unrelated edit',async t=>{
    const {a,b,log}=workspace(t);
    save(a,'Trip.md',note);save(a,'Trail.md','[[Trip]]\n');
    save(a,'Local.txt','untracked\n');
    const first=ReplicaFolder.create(engine,a,settings);
    const initial=first.initial;
    const key=Object.keys(initial.ids).find(id=>initial.ids[id]==='Trip.md');
    const server=open(t,new StoredReplicaLog(engine,log,{collection,initial}));
    assert.throws(()=>checkout(a,'status'),{code:'already_hosted'});
    assert.throws(()=>write(a,'recover'),{code:'already_hosted'});
    first.close();
    write(b,'join',{log,device:'desk'});
    const other=open(t,ReplicaFolder.open(engine,b));
    save(b,'.dark.md','local note');
    fs.renameSync(join(a,'Trip.md'),join(a,'Creek.md'));
    save(a,'Creek.md',note.replace('One','First'));
    save(b,'Trip.md',note.replace('Last','Third'));
    assert.deepEqual(checkout(a,'status').dirty.sort(),['Creek.md','Trip.md']);
    assert.throws(()=>checkout(a,'export'),{code:'dirty_checkout'});
    const captured=write(a,'capture');
    assert.equal(captured.captured.state,'pending');
    assert.equal(checkout(a,'view').visible.ids[key],'Creek.md');
    const pending=ReplicaFolder.inspect(engine,a);
    assert.deepEqual(parse(pending.archive),checkout(a,'export'));
    sync(a,log);
    await other.sync(server);
    const head=other.head;
    other.close();
    const left=open(t,ReplicaFolder.open(engine,a));
    await left.sync(server);
    assert.deepEqual(left.head,head);
    const expected=note.replace('One','First').replace('Last','Third');
    assert.equal(read(a,'Creek.md'),expected);
    assert.equal(read(b,'Creek.md'),expected);
    assert.equal(read(b,'.dark.md'),'local note');
    assert.equal(exists(b,'Local.txt'),false);
    assert.deepEqual(checkout(b,'view').confirmed,left.view().visible);
    assert.deepEqual(checkout(b,'query',{where:'title == "Trip"'}).results[0].paths,['Creek.md']);
    assert.equal(write(b,'capture').captured,undefined);
    assert.equal(left.capture(),undefined);
  });

  test(label+' and native folder commands keep a losing copy until the exact reviewed set is accepted',async t=>{
    const {a,b,log}=workspace(t);
    write(a,'init',settings);
    sync(a,log,{create:true});
    write(b,'join',{log,device:'second'});
    const author=open(t,ReplicaFolder.open(engine,a));
    const service=open(t,StoredReplicaLog.open(engine,log));
    author.submit('winner',create('a','Claim.md','confirmed'));
    submit(b,'loser',create('b','Claim.md','draft'));
    await author.sync(service);
    const report=sync(b,log);
    assert.deepEqual(report.held.map(row=>row.mutation),['loser']);
    assert.deepEqual(report.written,[]);
    assert.equal(read(b,'Claim.md'),'draft');
    const reader=ReplicaFolder.inspect(engine,b);
    assert.equal(reader.view.confirmed.files['Claim.md'],'confirmed');
    assert.deepEqual(reader.view.held,report.held);
    assert.throws(()=>write(b,'accept',{ids:['other']}),{code:'wrong_rejections'});
    assert.throws(()=>submit(b,'blocked',create('b','Test.md','text')),{code:'checkout_held'});
    save(b,'Claim.md','newer');
    assert.throws(()=>write(b,'accept',{ids:['loser']}),{code:'dirty_checkout'});
    assert.equal(read(b,'Claim.md'),'newer');
    save(b,'Claim.md','draft');
    assert.deepEqual(write(b,'accept',{ids:['loser']}).written,['Claim.md']);
    assert.equal(read(b,'Claim.md'),'confirmed');
    const recovered=ReplicaFolder.open(engine,b);
    const copy=recovered.view().rejections.loser.request.mutation.ops[0];
    assert.deepEqual(recovered.view().held,[]);
    recovered.close();
    submit(b,'rescue',{...copy,path:'Rescued.md'});
    sync(b,log);
    await author.sync(service);
    assert.equal(read(a,'Rescued.md'),'draft');
  });
}

test('a Blood API rename survives a restart, with numeric IDs, UTF-8, control bytes and tracked link edits',async t=>{
  const {a,b,log}=workspace(t);
  const initial={files:{'Café.md':'\ufeffWalk\n\u000b\n','See.md':'[[Café]]\r\n'},ids:{11:'Café.md',2:'See.md'}};
  write(a,'init',{...settings,initial});
  const previous=ReplicaFolder.inspect(wasm,a);
  assert.deepEqual(previous.view.visible.ids,initial.ids);
  sync(a,log,{create:true});
  write(b,'join',{log,device:'desk'});
  const peer=open(t,ReplicaFolder.open(native,b));
  const revision=peer.asCollection().read('Café.md').revision;
  const op={op:'rename',id:'11',from:'Café.md',to:'Map/Crête.md',update_refs:true,if_revision:revision};
  const result=submit(a,'rename',op);
  assert.equal(result.receipt.state,'pending');
  assert.deepEqual(result.written,['Café.md','Map/Crête.md','See.md']);
  assert.equal(read(a,'See.md'),'[[Crête]]\r\n');
  assert.equal(read(a,'Map/Crête.md'),initial.files['Café.md']);
  sync(a,log);
  const server=open(t,StoredReplicaLog.open(wasm,log));
  await peer.sync(server);
  assert.equal(read(b,'See.md'),'[[Crête]]\r\n');
  assert.deepEqual(ReplicaFolder.inspect(wasm,a).view.visible,peer.view().visible);
});

test('a long-lived Blood checkout holds the host lock and notices an edited marker',async t=>{
  const {a}=workspace(t);
  write(a,'init',settings);
  const child=spawn(binary,['checkout','serve',a,'--apply'],{stdio:['pipe','pipe','inherit']});
  const finished=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null)child.kill();await finished;});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const next=async()=>parse((await lines.next()).value);
  assert.equal((await next()).device,device);
  assert.throws(()=>ReplicaFolder.inspect(wasm,a),{code:'already_hosted'});
  assert.throws(()=>ReplicaFolder.open(native,a),{code:'already_hosted'});
  assert.throws(()=>checkout(a,'view'),{code:'already_hosted'});
  save(a,'Outside.md','local');
  child.stdin.write('{"action":"capture"}\n');
  assert.equal((await next()).pending,1);
  const file='.mdbase/blood-replica/checkout.json';
  const good=read(a,file);
  save(a,file,good.replace('local','other'));
  child.stdin.write('{"action":"capture"}\n');
  assert.equal((await next()).error.code,'invalid_checkout');
  assert.equal(read(a,'Outside.md'),'local');
  child.stdin.end();
  assert.deepEqual(await finished,[0,null]);
  save(a,file,good);
  assert.equal(ReplicaFolder.inspect(native,a).view.pending,1);
});

test('unchecked sources never enter a checkout and recognized non-default extensions survive a scan',t=>{
  const {a,b}=workspace(t);
  for(const [path,code] of [['Extra.txt','untracked_file'],['nested/mdbase.yaml','nested_collection'],
    ['node_modules/a.md','invalid_path'],['.hidden.md','invalid_path'],['.mdbase/a.md','invalid_path']]){
    const initial={files:{[path]:'ignored'}};
    assert.throws(()=>write(a,'init',{...settings,initial}),{code});
    assert.throws(()=>ReplicaFolder.create(wasm,b,{...settings,initial}),{code});
    assert.equal(exists(a,'.mdbase/blood-replica/checkout.json'),false);
    assert.equal(exists(b,'.mdbase/blood-replica/checkout.json'),false);
  }
  const initial={files:{'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  record_extensions: [md, txt]\n','Other.txt':'tracked\n'}};
  write(a,'init',{...settings,initial});
  assert.equal(read(a,'Other.txt'),'tracked\n');
  assert.deepEqual(ReplicaFolder.inspect(native,a).view.dirty,[]);
  save(a,'Other.txt','new text\n');
  assert.equal(write(a,'capture').pending,1);
  assert.equal(ReplicaFolder.inspect(wasm,a).view.visible.files['Other.txt'],'new text\n');
});

test('missing, stale, truncated and mismatched peers leave newer Markdown alone',t=>{
  const {home,a,b}=workspace(t);
  const db='.mdbase/blood-replica/peer.sqlite';
  const spare=join(home,'spare');
  const marker='.mdbase/blood-replica/checkout.json';
  write(a,'init',settings);
  write(b,'init',{...settings,device:'other'});
  fs.copyFileSync(join(a,db),spare);
  submit(a,'newer',create('id','Fresh.md','newer'));
  const good=read(a,marker);
  const check=code=>{
    assert.throws(()=>write(a,'recover'),{code});
    assert.throws(()=>ReplicaFolder.open(wasm,a),{code});
    assert.equal(read(a,'Fresh.md'),'newer');
    assert.equal(read(a,marker),good);
  };
  fs.copyFileSync(spare,join(a,db));
  check('stale_database');
  fs.copyFileSync(join(b,db),join(a,db));
  check('wrong_endpoint');
  fs.truncateSync(join(a,db));
  check('wrong_store');
  assert.equal(fs.statSync(join(a,db)).size,0);
  fs.unlinkSync(join(a,db));
  check('missing_replica');
  assert.equal(exists(a,db),false);
});

test('no implicit writes, no nested log and no out-of-tree target through a link',t=>{
  const {a,b}=workspace(t);
  assert.throws(()=>checkout(a,'init',settings),{code:'read_only'});
  assert.equal(exists(a,'.mdbase'),false);
  save(a,'A.md','original');
  write(a,'init',settings);
  const log=join(a,'dir/../log.sqlite');
  assert.throws(()=>sync(a,log,{create:true}),{code:'log_inside_checkout'});
  assert.equal(exists(a,'log.sqlite'),false);
  assert.throws(()=>write(a,'submit',{id:'x',mutation:{ops:[{op:'file_create'}]}}),{code:'unsupported_folder_op'});
  assert.throws(()=>checkout(a,'capture'),{code:'read_only'});
  assert.throws(()=>write(a,'submit',{id:'x',if_version:12,mutation:{ops:[create('x','Y.md','x')]}}),
    {code:'concurrent_modification'});
  fs.renameSync(join(a,'A.md'),join(b,'outside.md'));
  fs.symlinkSync(join(b,'outside.md'),join(a,'A.md'));
  assert.throws(()=>write(a,'capture'));
  assert.equal(read(b,'outside.md'),'original');
  fs.unlinkSync(join(a,'A.md'));
  fs.renameSync(join(b,'outside.md'),join(a,'A.md'));
  assert.equal(checkout(a,'view').pending,0);
});

test('recovery refuses a manifest with the same ID and different bytes before touching files',t=>{
  const {a}=workspace(t);
  for (const [name,data] of Object.entries({'A.md':'start\n','B.md':'to [[A]]\n','D.md':'unused\n'})) save(a,name,data);
  write(a,'init',settings);
  killCheckout(a,'published','save',settings);
  const path='.mdbase-blood-txn/manifest.json',original=read(a,path);
  save(a,path,original+'\n');
  assert.throws(()=>ReplicaFolder.open(native,a),/different file transaction/);
  assert.throws(()=>write(a,'recover'));
  assert.equal(read(a,path),original+'\n');
  assert.equal(read(a,'B.md'),'to [[A]]\n');
  save(a,path,original);
  assert.equal(write(a,'recover').pending,1);
  assert.equal(read(a,'B.md'),'to [[C]]\n');
  assert.equal(exists(a,'D.md'),false);
});

for(const kind of ['attachment','obstruction']) {
  test('a bad '+kind+' cannot advance the durable checkout cursor beyond the last representable page',async t=>{
    const {a,log}=workspace(t);
    save(a,'Read.md','ok\n');
    write(a,'init',settings);
    sync(a,log,{create:true});
    const archive=checkout(a,'export');
    const server=open(t,StoredReplicaLog.open(wasm,log));
    const sender=new Replica(wasm,{collection,device:'other',initial:archive.initial});
    assert.equal(sender.submit('ok',create('x','Test.md','valid')).state,'pending');
    const op=kind==='attachment'?JSON.parse(fs.readFileSync('examples/files.json','utf8')).mutations[1].ops[0]
      :create('y','Test.md/nested.md','invalid');
    assert.equal(sender.submit('bad',op,{clock_ms:42}).state,'pending');
    await sender.sync(server);
    assert.equal(server.head.seq,2);
    const code=kind==='attachment'?'unsupported_folder_seed':'path_obstructed';
    assert.throws(()=>sync(a,log),{code});
    assert.equal(exists(a,'Test.md'),false);
    assert.deepEqual(checkout(a,'export'),archive);
    assert.throws(()=>sync(a,log,{limit:1}),{code});
    assert.equal(write(a,'recover').head.seq,1);
    assert.equal(read(a,'Test.md'),'valid');
    assert.throws(()=>sync(a,log),{code});
    assert.equal(ReplicaFolder.inspect(native,a).view.head.seq,1);
  });
}

function colliding(t,count=1) {
  const {a,b,log}=workspace(t);
  write(a,'init',settings);
  sync(a,log,{create:true});
  write(b,'join',{log,device:'other'});
  const batch=prefix=>Array.from({length:count},(_,i)=>create(prefix+i,'Note'+i+'.md',prefix+i+'\n'));
  submit(a,'win',...batch('logged'));
  submit(b,'lose',...batch('mine'));
  sync(a,log);
  const report=sync(b,log);
  assert.equal(report.held.length,1);
  const view=checkout(b,'view');
  assert.equal(view.reviewable,true);
  assert.equal(view.record_holds.length,count);
  assert.deepEqual(ReplicaFolder.inspect(wasm,b).view.record_holds,view.record_holds);
  return {a,b,log,rows:view.record_holds};
}
const pick=({id,revision},how,text)=>({id,revision,how,...text!==undefined&&{text}});

test('offline choices account for all drafts before changing the checkout or the log',async t=>{
  const {a,b,log,rows}=colliding(t,3);
  const [one,two,three]=rows;
  const original=checkout(b,'view');
  const list=[pick(one,'keep_mine'),pick(two,'take_theirs'),pick(three,'use','chosen\n')];
  for(const [choices,code] of [
    [list.slice(1),'incomplete_review'],
    [[list[0],list[0],list[1]],'incomplete_review'],
    [[{...list[0],revision:two.revision},list[1],list[2]],'hold_changed'],
    [[list[0],list[1],pick(three,'use')],'invalid_request'],
  ]){
    assert.throws(()=>write(b,'resolve',{id:'answer',choices}),{code});
    assert.deepEqual(checkout(b,'view'),original);
  }
  const choices=list.toReversed();
  assert.throws(()=>write(b,'resolve',{id:'lose',choices}),{code:'mutation_reused'});
  save(b,'Other.md','new outside document');
  assert.throws(()=>write(b,'resolve',{id:'answer',choices}),{code:'dirty_checkout'});
  fs.unlinkSync(join(b,'Other.md'));
  const result=write(b,'resolve',{id:'answer',choices});
  assert.equal(result.receipt.state,'pending');
  assert.equal(read(b,one.path),one.mine);
  assert.equal(read(b,two.path),two.theirs);
  assert.equal(read(b,three.path),'chosen\n');
  const folder=ReplicaFolder.open(wasm,b);
  const service=StoredReplicaLog.open(wasm,log);
  try {
    assert.deepEqual(folder.view().held,[]);
    await folder.sync(service);
    assert.equal(folder.receipt('answer').state,'confirmed');
    assert.equal(folder.receipt('lose').state,'rejected');
    assert.equal(service.head.seq,2);
  }finally{folder.close();service.close()}
  sync(a,log);
  assert.deepEqual(checkout(a,'view').visible,checkout(b,'view').visible);
});

test('a remote edit invalidates an offline choice without releasing the draft',async t=>{
  const {a,b,log,rows:[row]}=colliding(t);
  const decision=pick(row,'take_theirs');
  submit(a,'newer',{op:'document',id:row.record,base:{path:row.path,document:row.theirs},new:{path:row.path,document:'newer\n'}});
  sync(a,log);
  sync(b,log);
  const [next]=checkout(b,'view').record_holds;
  assert.equal(next.id,row.id);
  assert.equal(next.theirs,'newer\n');
  assert.notEqual(next.revision,row.revision);
  assert.throws(()=>write(b,'resolve',{id:'answer',choices:[decision]}),{code:'hold_changed'});
  assert.equal(read(b,row.path),row.mine);
  const folder=ReplicaFolder.open(wasm,b);
  try{
    assert.throws(()=>folder.resolveHolds('answer',[decision]),{code:'hold_changed'});
    assert.deepEqual(folder.resolveHolds('answer',[pick(next,'take_theirs')]),{written:[row.path]});
  }finally{folder.close()}
  assert.equal(read(b,row.path),next.theirs);
  assert.deepEqual(checkout(b,'view').held,[]);
});

for(const backend of ['standalone','wasm']){
  test(backend+' recovers a single offline resolution across queue and publication boundaries',{timeout:120000},async t=>{
    for(const cut of ['capturing','peer-before-commit','submitted','checkpoint','projecting','published',
                      'backup-0','install-0','committed','release-new','retired']){
      const {a,b,log,rows:[row]}=colliding(t);
      const request={id:'answer',choices:[pick(row,'use','chosen\n')]};
      killCheckout(b,cut,'resolve',request);
      if(backend==='standalone')write(b,'recover');
      else ReplicaFolder.open(wasm,b).close();
      const recovered=checkout(b,'view');
      assert.deepEqual(recovered.held,[],cut);
      assert.deepEqual(recovered.dirty,[],cut);
      assert.equal(read(b,row.path),'chosen\n',cut);
      assert.equal(recovered.receipts.answer.state,'pending',cut);
      assert.equal(recovered.receipts.lose.state,'rejected',cut);
      const retry=write(b,'resolve',request);
      assert.deepEqual(retry.receipt,recovered.receipts.answer,cut);
      assert.deepEqual(retry.written,[],cut);
      assert.equal(retry.replayed,true,cut);
      sync(b,log);
      sync(a,log);
      assert.equal(read(a,row.path),'chosen\n',cut);
      assert.equal(checkout(a,'view').head.seq,2,cut);
    }
  });
}

for(const backend of ['native','wasm']){
  test('standalone recovers '+backend+' batch offline choices after a lost reply or partial install',{timeout:120000},t=>{
    for(const cut of ['capturing','submitted','checkpoint','projecting','published',
                      'backup-0','install-0','backup-1','install-1','committed','release-new','retired']){
      const {a,b,log,rows}=colliding(t,2);
      const child=spawnSync(process.execPath,['--no-warnings','test/journal-child.mjs',b,cut,'replica',backend,'resolve'],
                            {encoding:'utf8',timeout:30000});
      assert.equal(child.signal,'SIGKILL',cut+' '+child.stderr);
      write(b,'recover');
      const view=checkout(b,'view');
      assert.equal(view.pending,1,cut);
      assert.deepEqual(view.held,[],cut);
      assert.deepEqual(view.dirty,[],cut);
      assert.equal(view.receipts.lose.state,'rejected');
      assert.equal(view.receipts.answer.state,'pending');
      for(const row of rows)assert.equal(read(b,row.path),'fixed '+row.path+'\n');
      sync(b,log);sync(a,log);
      const final=checkout(a,'view');
      assert.equal(final.head.seq,2,cut);
      for(const row of rows)assert.equal(read(a,row.path),'fixed '+row.path+'\n');
    }
  });
}

test('offline review never retires implicit link updates with a single answer',t=>{
  const {a,b,log}=workspace(t);
  save(a,'Trail.md','See [[Trip]]\n');save(a,'Trip.md',note);
  write(a,'init',settings);
  sync(a,log,{create:true});
  write(b,'join',{log,device:'desk'});
  const ids=checkout(b,'view').visible.ids;
  const id=Object.keys(ids).find(k=>ids[k]==='Trip.md');
  submit(b,'move',{op:'rename',id,from:'Trip.md',to:'Taken.md',update_refs:true});
  const edited=read(b,'Trail.md');
  assert.ok(edited.includes('Taken'),edited);
  submit(a,'claim',create('other','Taken.md','Another document'));
  sync(a,log);
  assert.equal(sync(b,log).held.length,1);
  const {record_holds:rows,reviewable}=checkout(b,'view');
  assert.equal(reviewable,false);
  assert.equal(rows.length,1);
  const choices=rows.map(row=>pick(row,'take_theirs'));
  assert.throws(()=>write(b,'resolve',{id:'one',choices}),{code:'unsupported_folder_op'});
  const folder=ReplicaFolder.open(wasm,b);
  try{
    assert.equal(folder.view().reviewable,false);
    assert.throws(()=>folder.resolveHolds('two',choices),{code:'unsupported_folder_op'});
    assert.equal(folder.view().held.length,1);
    assert.equal(folder.pending,0);
  }finally{folder.close()}
  assert.equal(read(b,'Trail.md'),edited);
  assert.equal(read(b,'Taken.md'),note);
  assert.equal(exists(b,'Trip.md'),false);
});

test('offline choices check the byte revision when the competing edit only reaches the log later',t=>{
  const {a,b,log,rows:[row]}=colliding(t);
  const {receipt}=write(b,'resolve',{id:'retry',choices:[pick(row,'use','second draft\n')]});
  assert.equal(receipt.state,'pending');
  submit(a,'update',{op:'document',id:row.record,base:{path:row.path,document:row.theirs},
    new:{path:row.path,document:'updated elsewhere\n'}});
  sync(a,log);
  assert.equal(sync(b,log).held.length,1);
  const next=checkout(b,'view');
  assert.equal(next.receipts.retry.state,'rejected');
  const [updated]=next.record_holds;
  assert.equal(updated.mine,'second draft\n');
  assert.equal(updated.theirs,'updated elsewhere\n');
  assert.equal(read(b,row.path),updated.mine);
  assert.notEqual(updated.id,row.id);
  assert.throws(()=>write(b,'resolve',{id:'stale',choices:[pick(row,'take_theirs')]}),{code:'hold_changed'});
  write(b,'resolve',{id:'ready',choices:[pick(updated,'keep_mine')]});
  sync(b,log);sync(a,log);
  assert.equal(read(a,row.path),updated.mine);
  assert.equal(checkout(a,'view').head.seq,3);
});
