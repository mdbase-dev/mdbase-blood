import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,existsSync,rmSync,symlinkSync,linkSync,readdirSync,statSync} from 'node:fs';
import {parse,formatReply} from '../lib/engine.mjs';

const env={...process.env,NODE_NO_WARNINGS:'1'};
function run(program,args,input,expected=0){
  const result=spawnSync(program,args,{input:input===undefined?'':typeof input==='string'?input:formatReply(input),
    encoding:'utf8',maxBuffer:64*1024*1024,timeout:50000,env});
  if(result.error)throw result.error;
  assert.equal(result.status,expected,[args.join(' '),result.stderr,result.stdout.slice(0,340)].join('\n'));
  if(expected===2){assert.equal(result.stdout,'');return result.stderr;}
  return parse(result.stdout);
}
function checkout(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR??'build','peer-terminal-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const a=join(root,'field'),b=join(root,'desk'),db=join(root,'shared.sqlite');
  mkdirSync(a);mkdirSync(b);
  function file(name,obj){const path=join(root,name);writeFileSync(path,formatReply(obj));return path;}
  function host(dir,backend){
    return (args,input,expected)=>run(process.execPath,['bin/mdbase-blood.mjs',
      ...(backend==='native'?['--native']:[]),...(dir?['-C',dir]:[]),'peer',...args],input,expected);
  }
  return {root,a,b,db,file,field:host(a,'native'),desk:host(b,'wasm'),sql:host(null,'wasm')};
}
const exchange=(args,input)=>run('build/mdbase',['exchange',...args],input);
const read=(dir,path)=>readFileSync(join(dir,path),'utf8');
const save=(dir,path,text)=>writeFileSync(join(dir,path),text);
const op=(id,body)=>({op:'create',id,path:'Claim.md',body});

test('command line joins a folder, captures an outside edit and merges with an offline rename',t=>{
  const {a,b,db,field,desk,sql}=checkout(t);
  const note='---\n# memo\ntitle: Walk\n---\nFirst\n';
  save(a,'Trip.md',note);save(a,'Itinerary.md','See [[Trip]].\n');
  const first=field(['init','walking','field','--apply']);
  const id=Object.keys(first.ids).find(id=>first.ids[id]==='Trip.md');
  assert(id);
  assert.match(field(['sync',db,'--apply'],undefined,2),/missing_store/);
  assert(!existsSync(db));
  field(['sync',db,'--create-only','--apply']);
  assert.match(field(['sync',db,'--create-only','--apply'],undefined,2),/exists/);
  desk(['join',db,'desk','--apply']);
  assert.equal(read(b,'Trip.md'),note);
  const outside=note.replace('First','First\nObserved today');
  save(a,'Trip.md',outside);
  assert.deepEqual(field(['status']).dirty,['Trip.md']);
  assert.match(field(['export'],undefined,2),/capture/i);
  const captured=field(['capture','--apply']);
  assert.equal(captured.receipt.state,'pending');
  const edit={op:'rename',id,from:'Trip.md',to:'Creek.md',update_refs:true};
  assert.equal(desk(['edit','move','-','--apply'],edit).pending,1);
  assert.equal(desk(['edit','move','-','--apply'],edit).replayed,true);
  const pending=desk(['export']);
  assert.equal(pending.pending.length,1);
  assert.equal(exchange(['inspect','-'],pending).visible.files['Itinerary.md'],'See [[Creek]].\n');
  field(['sync',db,'--limit','1','--apply']);
  desk(['sync',db,'--apply']);
  const checked=field(['sync',db,'--apply']);
  assert.equal(checked.head.seq,2);
  assert.equal(checked.pending,0);
  assert.equal(read(a,'Creek.md'),outside);
  assert.equal(read(b,'Creek.md'),outside);
  assert.equal(read(a,'Itinerary.md'),'See [[Creek]].\n');
  assert.equal(read(b,'Itinerary.md'),read(a,'Itinerary.md'));
  const verified=exchange(['inspect','-'],sql(['log',db]));
  assert.deepEqual(verified.confirmed,exchange(['inspect','-'],desk(['export'])).visible);
});

test('offline browser archive, terminal client, SQLite import, folder editor and return archive',t=>{
  const {db,sql,field,file,a}=checkout(t);
  const initial={files:{'Maps.md':'---\n# retain\ntitle: Print maps\nstatus: open\n---\nOne\n','Guide.md':'See [[Maps]].\n'},
    ids:{maps:'Maps.md',guide:'Guide.md'}};
  const seed=exchange(['new','creek-survey','-'],initial);
  const start=file('start',seed);
  const peer=file('peer',exchange(['fork',start,'browser']));
  const queued=exchange(['edit',peer,'m','-'],{op:'update',id:'maps',patch:{title:'Print ridge map'}});
  const first=exchange(['sync',start,'-','--only','log'],queued);
  assert.equal(sql(['import',db,'-','--create-only','--apply'],first).added,1);
  assert.deepEqual(sql(['log',db]),first);
  field(['join',db,'field','--apply']);
  assert.match(read(a,'Maps.md'),/Print ridge map/);
  save(a,'Maps.md',read(a,'Maps.md')+'Checked by hand.\n');
  field(['capture','--apply']);
  const folder=file('folder',field(['export']));
  const log=exchange(['sync','-',folder,'--only','log'],first);
  assert.equal(log.entries.length,2);
  assert.equal(sql(['import',db,'-','--apply'],log).added,1);
  assert.equal(sql(['import',db,'-','--apply'],log).added,0);
  assert.match(sql(['import',db,'-','--apply'],first,2),/diverged/);
  const rejoined=field(['sync',db,'--apply']);
  assert.equal(rejoined.pending,0);
  assert.equal(rejoined.head.seq,2);
  assert.deepEqual(sql(['log',db]),log);
  const view=exchange(['inspect','-'],exchange(['sync',file('updated',log),'-','--only','peer:browser'],queued));
  assert.equal(view.head.seq,2);
  assert.equal(view.visible.files['Maps.md'],read(a,'Maps.md'));
  assert.match(read(a,'Maps.md'),/# retain/);
});

test('a refused save holds the local file until exact review and survives acceptance in the archive',t=>{
  const {db,field,desk,b}=checkout(t);
  field(['init','trip','north','--apply']);field(['sync',db,'--create-only','--apply']);
  desk(['join',db,'south','--apply']);
  field(['edit','f','-','--apply'],op('x','first'));
  desk(['edit','d','-','--apply'],op('y','second'));
  field(['sync',db,'--apply']);
  const seen=desk(['sync',db,'--apply'],undefined,1);
  assert.equal(seen.valid,false);assert.equal(seen.held[0].mutation,'d');
  assert.equal(read(b,'Claim.md'),'second');
  assert.match(desk(['accept','wrong','--apply'],undefined,2),/wrong_rejections/);
  assert.equal(read(b,'Claim.md'),'second');
  assert.equal(desk(['status'],undefined,1).held.length,1);
  assert.equal(desk(['accept','d','--apply']).held.length,0);
  assert.equal(read(b,'Claim.md'),'first');
  assert.equal(desk(['export']).rejected.d.request.mutation.ops[0].body,'second');
});

test('read-only commands refuse unexpected writes, unsafe logs and a damaged seed',t=>{
  const {a,field,db,sql,root}=checkout(t);
  assert.match(field(['init','walk','fd'],undefined,2),/--apply/);
  assert.equal(existsSync(join(a,'.mdbase')),false);
  assert.match(sql(['import',db,'-','--apply','--create-only'],'{"device":"torn"}',2),/wrong_endpoint/);
  assert.equal(existsSync(db),false);
  field(['init','walk','fd','--apply']);
  const inside=join(a,'not-allowed.sqlite');
  assert.match(field(['sync',inside,'--create-only','--apply'],undefined,2),/outside/);
  assert.equal(existsSync(inside),false);
  assert.match(field(['status','--apply'],undefined,2),/Unexpected/);
  assert.match(field(['sync',db,'--apply','--limit','0'],undefined,2),/limit/);
  assert.match(field(['sync',db,'--apply','--where','x'],undefined,2),/Unexpected/);
  field(['sync',db,'--create-only','--apply']);
  const marks=dir=>readdirSync(dir,{recursive:true}).sort().map(file=>{
    const info=statSync(join(dir,file),{bigint:true});return [file,info.size,info.mtimeNs,info.ctimeNs,info.ino];
  });
  const baseline=marks(root);
  field(['status']);field(['export']);sql(['log',db]);
  assert.deepEqual(marks(root),baseline);
  assert.equal(statSync(db).mode&0o077,0);
  const alias=join(root,'alias.sqlite');
  symlinkSync('shared.sqlite',alias);
  assert.match(sql(['log',alias],undefined,2),/unsafe/);
  linkSync(db,join(root,'twin.sqlite'));
  assert.match(sql(['log',db],undefined,2),/unsafe/);
});
