import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,statSync,
  symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {parse,formatReply} from '../lib/engine.mjs';
import {SQLiteFileStore} from '../lib/stored-files.mjs';

const png=Buffer.from([0x89,0x50,0,0xff,0xfe,10,13,0,1]),mine=Buffer.from([0,1,2,0xff]),theirs=Buffer.from([7,0,0xfe]);
const revision=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const env={...process.env,NODE_NO_WARNINGS:'1'};
const save=(dir,name,data)=>{mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),data);};
const read=(dir,name)=>readFileSync(join(dir,name));
const has=(dir,name)=>existsSync(join(dir,name));
const visible=dir=>readdirSync(dir).filter(name=>!name.startsWith('.')).sort();

function site(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','peer-files-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const a=join(root,'field'),b=join(root,'desk'),db=join(root,'log.sqlite'),files=join(root,'files.sqlite');
  mkdirSync(a);mkdirSync(b);
  const host=(dir,backend)=>(args,{input,code=0}={})=>{
    const result=spawnSync(process.execPath,['bin/mdbase-blood.mjs',...backend,'-C',dir,'peer',...args],
      {input:input===undefined?'':formatReply(input),encoding:'utf8',maxBuffer:64*1024*1024,timeout:50000,env});
    if(result.error)throw result.error;
    assert.equal(result.status,code,[args.join(' '),result.stderr,result.stdout.slice(0,600)].join('\n'));
    if(code===2){assert.equal(result.stdout,'');return result.stderr;}
    return parse(result.stdout);
  };
  const field=host(a,['--native']),desk=host(b,[]);
  const share=['--shared-files',files,'--apply'];
  return {root,a,b,db,files,share,field,desk,
    start(){
      save(a,'Trip.md','See ![[photo.png]]\n');save(a,'photo.png',png);
      field(['init','walk','field','--attachments','--apply']);
      field(['sync',db,'--create-only',...share]);
    },
    join(){return desk(['join',db,'desk','--attachments',...share]);}};
}
const choose=(rows,how,extra)=>rows.map(({id,revision})=>({id,revision,how,...extra}));

test('two folders exchange notes and attachments through the command line',t=>{
  const {a,b,db,files,share,field,desk,start,join:enter}=site(t);
  start();
  assert.equal(statSync(files).mode&0o077,0);
  const joined=enter();
  assert.equal(joined.valid,true);
  assert.deepEqual(joined.missing,[]);
  assert.deepEqual(joined.exchange.files.fetched,{count:1,bytes:png.length});
  assert.deepEqual(read(b,'photo.png'),png);
  const [id]=Object.keys(joined.attachments);
  assert.deepEqual({...joined.attachments[id]},{path:'photo.png',revision:revision(png),size:png.length});
  renameSync(join(a,'photo.png'),join(a,'map.png'));
  save(a,'data/raw.bin',mine);
  assert.deepEqual(field(['status']).dirty.sort(),['data/raw.bin','map.png','photo.png']);
  assert.equal(field(['capture','--apply']).receipt.state,'pending');
  assert.equal(field(['sync',db,...share]).exchange.files.published.count,1);
  desk(['sync',db,...share]);
  assert.deepEqual(read(b,'map.png'),png);
  assert.deepEqual(read(b,'data/raw.bin'),mine);
  assert.equal(has(b,'photo.png'),false);
  assert.equal(desk(['status']).attachments[id].path,'map.png');
  // An API move takes the visible ID and rewrites no bytes.
  desk(['edit','move','-','--apply'],{input:{op:'file_move',id,from:'map.png',to:'art/map.png'}});
  desk(['sync',db,...share]);field(['sync',db,...share]);
  assert.deepEqual(read(a,'art/map.png'),png);
  assert.deepEqual(field(['status']).dirty,[]);
});

test('attachments need an explicit choice on every device',t=>{
  const {a,b,db,files,share,field,desk,start,root}=site(t);
  save(a,'Trip.md','plain\n');save(a,'photo.png',png);
  assert.match(field(['init','walk','field','--shared-files',files,'--apply'],{code:2}),/Only join, sync and repair/);
  assert.match(field(['init','walk','field','--attachments'],{code:2}),/--apply/);
  assert.equal(has(a,'.mdbase'),false);
  const plain=field(['init','walk','field','--apply']);
  assert.equal(plain.missing,undefined);
  assert.equal(plain.attachments,undefined);
  assert.match(field(['sync',db,'--create-only',...share],{code:2}),/without --attachments/);
  assert.match(field(['sync',db,'--create-only','--attachments','--apply'],{code:2}),/init or join/);
  assert.equal(existsSync(db)||existsSync(files),false);
  rmSync(join(a,'.mdbase'),{recursive:true});
  start();
  assert.match(field(['sync',db,'--apply'],{code:2}),/has attachments. Sync with --shared-files/);
  assert.match(desk(['join',db,'desk','--attachments','--apply'],{code:2}),/together/);
  assert.match(desk(['join',db,'desk',...share],{code:2}),/together/);
  assert.match(desk(['join',db,'desk','--apply'],{code:2}),/log has attachments/);
  assert.equal(has(b,'.mdbase'),false);
  // An unrelated file in the target is neither imported nor replaced.
  save(b,'loose.png',mine);
  assert.match(desk(['join',db,'desk','--attachments',...share],{code:2}),/nonempty_checkout/);
  assert.deepEqual(read(b,'loose.png'),mine);
  assert.deepEqual(visible(b),['loose.png']);
  assert.deepEqual(visible(root),['desk','field','files.sqlite','log.sqlite']);
});

test('shared files cannot alias the log, a sidecar, a link or a checkout',t=>{
  const {a,b,db,files,share,field,desk,start,root}=site(t);
  save(a,'photo.png',png);
  field(['init','walk','field','--attachments','--apply']);
  const first=(log,path,problem)=>{
    assert.match(field(['sync',log,'--create-only','--shared-files',path,'--apply'],{code:2}),problem);
    assert.equal(existsSync(db),false);
  };
  first(db,db,/separate files/);
  first(db,join(root,'desk','..','log.sqlite'),/separate files/);
  symlinkSync(root,join(root,'again'));
  first(db,join(root,'again','log.sqlite'),/separate files/);
  first(db,db+'-wal',/\.sqlite/);
  first(db,join(a,'files.sqlite'),/outside/);
  assert.equal(has(a,'files.sqlite'),false);
  symlinkSync(a,join(root,'alias'));
  first(db,join(root,'alias','files.sqlite'),/outside/);
  symlinkSync('elsewhere',join(root,'link.sqlite'));
  first(db,join(root,'link.sqlite'),/unsafe/);
  save(root,'side.sqlite-wal','');
  linkSync(join(root,'side.sqlite-wal'),join(root,'twin'));
  first(db,join(root,'side.sqlite'),/unsafe/);
  // A leftover store of something else isn't adopted for a new log.
  const other=new SQLiteFileStore(join(root,'other.sqlite'));
  other.put(revision(mine),mine);other.close();
  first(db,join(root,'other.sqlite'),/fresh filename/);
  assert.match(field(['sync',db,...share],{code:2}),/Missing shared files/);
  assert.equal(existsSync(files),false);
  start_after();
  // Another device's private store has the same schema. It isn't shared.
  assert.match(desk(['join',db,'desk','--attachments','--shared-files',
    join(a,'.mdbase/blood-replica/files.sqlite'),'--apply'],{code:2}),/outside every checkout/);
  assert.match(desk(['join',db,'desk','--attachments','--shared-files',join(root,'typo.sqlite'),'--apply'],{code:2}),/Missing shared files/);
  assert.match(desk(['join',db,'desk','--attachments','--shared-files',join(root,'other.sqlite'),'--apply'],{code:2}),/none of the attachments/);
  assert.equal(existsSync(join(root,'typo.sqlite')),false);
  assert.equal(has(b,'.mdbase'),false);
  save(a,'photo.png',theirs);
  assert.match(field(['sync',db,'--shared-files',join(root,'other.sqlite'),'--apply'],{code:2}),/none of the attachments/);
  assert.equal(field(['sync',db,...share]).head.seq,1);
  function start_after(){field(['sync',db,'--create-only',...share]);}
});

test('the first bytes are shared before the log, and an interrupted first sync can be repeated',t=>{
  const {a,db,files,share,field,join:enter,root,b}=site(t);
  save(a,'photo.png',png);
  field(['init','walk','field','--attachments','--apply']);
  save(root,'log.sqlite','in the way');
  assert.match(field(['sync',db,'--create-only',...share],{code:2}),/exists/);
  assert.equal(existsSync(files),false);
  unlinkSync(db);
  // This is what an exit between the two steps leaves behind.
  const partial=new SQLiteFileStore(files);
  partial.put(revision(png),png);partial.close();
  field(['sync',db,'--create-only',...share]);
  enter();
  assert.deepEqual(read(b,'photo.png'),png);
});

test('missing bytes are named and the previous snapshot stays until they arrive',t=>{
  const {a,b,db,files,share,field,desk,start,join:enter,root}=site(t);
  start();enter();
  const old=join(root,'old.sqlite');
  copyFileSync(files,old);
  save(a,'late.jpg',theirs);save(a,'Trip.md','with a late photo\n');
  field(['sync',db,...share]);
  const report=desk(['sync',db,'--shared-files',old,'--apply'],{code:1});
  assert.equal(report.valid,false);
  assert.equal(report.error,'file_missing');
  assert.deepEqual(report.missing,['late.jpg']);
  assert.equal(read(b,'Trip.md').toString(),'See ![[photo.png]]\n');
  assert.equal(has(b,'late.jpg'),false);
  const waiting=desk(['status'],{code:1});
  assert.deepEqual(waiting.missing,['late.jpg']);
  assert.deepEqual(waiting.missing_files,[{path:'late.jpg',revision:revision(theirs),size:theirs.length}]);
  assert.deepEqual(desk(['recover','--apply'],{code:1}).missing,['late.jpg']);
  assert.deepEqual(desk(['sync',db,...share]).missing,[]);
  assert.deepEqual(read(b,'late.jpg'),theirs);
  assert.equal(read(b,'Trip.md').toString(),'with a late photo\n');
});

test('a review settles note text and attachment bytes in one step',t=>{
  const {a,b,db,share,field,desk,start,join:enter,root}=site(t);
  start();enter();
  save(a,'Trip.md','field text\n');save(a,'photo.png',theirs);
  save(b,'Trip.md','desk text\n');save(b,'photo.png',mine);
  field(['sync',db,...share]);
  const seen=desk(['sync',db,...share],{code:1});
  const held=desk(['status'],{code:1});
  assert.equal(held.reviewable,true);
  assert.deepEqual(held.file_holds,seen.file_holds);
  const [note]=held.record_holds,[file]=held.file_holds;
  assert.deepEqual([note.mine,note.theirs],['desk text\n','field text\n']);
  assert.deepEqual([file.mine.revision,file.theirs.revision],[revision(mine),revision(theirs)]);
  // Look at the other version before choosing.
  const copy=join(root,'theirs.png'),fetch=['attachment',file.theirs.revision,copy];
  assert.match(desk(fetch,{code:2}),/--apply/);
  assert.equal(desk([...fetch,'--apply']).size,theirs.length);
  assert.deepEqual(readFileSync(copy),theirs);
  assert.match(desk([...fetch,'--apply'],{code:2}),/EEXIST/);
  assert.match(desk(['attachment',file.theirs.revision,join(b,'x.png'),'--apply'],{code:2}),/outside the checkout/);
  assert.match(desk(['attachment',revision(Buffer.from('?')),join(root,'none'),'--apply'],{code:2}),/no attachment/);
  assert.equal(has(root,'none'),false);
  const choices=[...choose([note],'use',{text:'both texts\n'}),...choose([file],'keep_both')];
  const resolve=['resolve','-','--apply'];
  const refuse=(input,problem)=>{
    assert.match(desk(resolve,{input,code:2}),problem);
    assert.equal(read(b,'Trip.md').toString(),'desk text\n');
    assert.deepEqual(read(b,'photo.png'),mine);
  };
  assert.match(desk(['resolve','-'],{input:choices,code:2}),/--apply/);
  refuse({choices},/array/);
  refuse([choices[0]],/incomplete_review/);
  refuse([choices[0],{...choices[1],revision:revision(png)}],/hold_changed/);
  refuse([choices[0],{...choices[1],how:'use',text:'x'}],/invalid_request/);
  save(b,'photo.png',Buffer.from('newer'));
  assert.match(desk(resolve,{input:choices,code:2}),/dirty_checkout/);
  assert.equal(read(b,'photo.png').toString(),'newer');
  save(b,'photo.png',mine);
  const done=desk(resolve,{input:choices});
  assert.equal(done.receipt.state,'pending');
  assert.deepEqual(done.held,[]);
  const retry=desk(resolve,{input:choices.toReversed()});
  assert.deepEqual(retry.receipt,done.receipt);
  assert.deepEqual(retry.written,[]);
  desk(['sync',db,...share]);field(['sync',db,...share]);
  for(const dir of [a,b]){
    assert.equal(read(dir,'Trip.md').toString(),'both texts\n');
    assert.deepEqual(read(dir,'photo.png'),theirs);
    const other=visible(dir).filter(name=>!['Trip.md','photo.png'].includes(name));
    assert.equal(other.length,1);
    assert.deepEqual(read(dir,other[0]),mine);
  }
});

test('accept takes every logged version, attachments included',t=>{
  const {a,b,db,share,field,desk,start,join:enter}=site(t);
  start();enter();
  save(a,'photo.png',theirs);save(b,'photo.png',mine);
  field(['sync',db,...share]);
  const {held}=desk(['sync',db,...share],{code:1});
  assert.deepEqual(desk(['accept',...held.map(row=>row.mutation),'--apply']).written,['photo.png']);
  assert.deepEqual(read(b,'photo.png'),theirs);
});

for(const how of ['keep_mine','take_theirs','delete'])test('a file hold accepts '+how,t=>{
  const {a,b,db,share,field,desk,start,join:enter,root}=site(t);
  start();enter();
  save(a,'photo.png',theirs);save(b,'photo.png',mine);
  field(['sync',db,...share]);
  const {file_holds}=desk(['sync',db,...share],{code:1});
  const done=desk(['resolve','-','--apply'],{input:choose(file_holds,how)});
  assert.equal(done.receipt===undefined,how==='take_theirs');
  desk(['sync',db,...share]);field(['sync',db,...share]);
  for(const dir of [a,b]){
    if(how==='delete')assert.equal(has(dir,'photo.png'),false);
    else assert.deepEqual(read(dir,'photo.png'),how==='keep_mine'?mine:theirs);
  }
  // The version that lost can still be saved from this device.
  const copy=join(root,'rescued.png');
  desk(['attachment',revision(mine),copy,'--apply']);
  assert.deepEqual(readFileSync(copy),mine);
});

test('a checkout without attachments can review held text too',t=>{
  const {a,b,db,field,desk}=site(t);
  field(['init','walk','field','--apply']);
  field(['sync',db,'--create-only','--apply']);desk(['join',db,'desk','--apply']);
  // An explicit name is refused when taken. Outside edits get a new one.
  const create=(id,body)=>({input:{op:'create',id,path:'Trip.md',body}});
  field(['edit','f','-','--apply'],create('x','field\n'));desk(['edit','d','-','--apply'],create('y','desk\n'));
  field(['sync',db,'--apply']);
  const held=desk(['sync',db,'--apply'],{code:1});
  assert.equal(held.file_holds,undefined);
  desk(['resolve','-','--apply'],{input:choose(held.record_holds,'keep_mine')});
  desk(['sync',db,'--apply']);field(['sync',db,'--apply']);
  assert.equal(read(a,'Trip.md').toString(),'desk\n');
});
