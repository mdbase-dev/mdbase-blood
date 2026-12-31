// Alternate the stock Rust planner and the embedded Blood planner over one
// durable Connect folder, moving targets of awkwardly spelled links. Before
// each Blood step the closed folder is cloned and stock Rust takes the same
// step on the clone, so its exact bytes are the oracle for that step alone.
// Every step is a new process. Never load both addons in one process.
//   node scripts/switch-links.mjs [--stock|--control] [--json FILE]
// --stock runs only Rust, with a Rust clone at each step, to check the oracle.
// --control runs the hybrid binaries with their planner switched back to Rust,
// so any difference or failure it reports comes from this script or the hosts.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {hash} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(import.meta.url),home=resolve(dirname(script),'..');
const at=path=>join(home,path);
const hosts={
  rust:{addon:at('.reference/node/rust.node'),stdio:at('build/reference-stdio')},
  blood:{addon:at('build/hybrid.node'),stdio:at('build/hybrid-stdio')},
};
const nbsp='\u00a0';
const config='spec_version: "0.3.0"\nname: Spelled links\nsettings:\n  timezone: UTC\n';
const type='---\nkind: mdbase.type\nname: refs\nmatch: {path_glob: "Notes/A.md"}\nschema:\n'
  +'  dialect: json-schema-2020-12\n  value: {type: object}\ncollection:\n  links:\n    ref: {}\n    refs[]: {}\n---\n';

// NAME is the path from the root, FILE its last part and STEM drops .md.
const paths=[
  '[t](FILE)','[t](FILE "T")',"[t](FILE 'T')",'[t](FILE  "T")','[t](FILE )','![t](FILE "T")','[t](./FILE "T")',
  '[t](/NAME "T")','[t](../NAME "T")','[t](FILE#Part%20two "T")','[t](FILE "a#b")','[t](FILE "a (b) c")',
  '[t](<FILE>)','[t](<FILE> "T")','[t](<FILE>  )','[t](<FILE#Part two> "T")','![t](<./FILE> "T")',
  '[[NAME]]','[[ NAME ]]','[[\tNAME\t|t]]','[['+nbsp+'NAME'+nbsp+']]','[['+nbsp+'NAME'+nbsp+'|'+nbsp+'t'+nbsp+']]',
  '![[NAME|300]]','![[ NAME | 300 ]]','![[ ./FILE |300]]','[[/NAME]]','[[ /NAME #Part ]]','[[ ../NAME ]]',
  '[[NAME # Part | t ]]','[[ NAME#^block|t]]','[[ NAME | a#b ]]',
];
const names=['[[STEM]]','[[ STEM ]]','[['+nbsp+'STEM'+nbsp+']]','[[ STEM | t ]]','![[ STEM |300]]','[[STEM #Part]]',
  '[[ STEM#^block | t ]]','[[FILE]]','[[ FILE ]]'];
const ignored=['`[[ NAME ]]`','`[t](FILE "T")`','\\[t](FILE "T")','[t]( FILE)',"[t](<FILE> 'T')",'[t](#FILE)',
  '[t](https://example.org/FILE "T")','[[ Missing/FILE ]]'];
const spell=(list,path)=>list.map(s=>s.replaceAll('NAME',path).replaceAll('FILE',path.split('/').at(-1))
  .replaceAll('STEM',path.split('/').at(-1).replace(/\.md$/,'')));
const block=(path,named=true)=>[...spell(paths,path),...named?spell(names,path):[],...spell(ignored,path)].join('\n')+'\n';
const page=(path,named)=>'---\nref: '+JSON.stringify(spell(['[t](FILE "T")'],path)[0])+' # keep\nrefs:\n'
  +spell(['[t](<FILE> "T")','[[ NAME | a#b ]]','[['+nbsp+'NAME'+nbsp+']]','FILE#Part',' [[ NAME ]] '],path)
    .map(s=>'  - '+JSON.stringify(s)+'\n').join('')+'  - other\n---\né 🌵\n'+block(path,named);
// At the root a relative link and a rooted wiki link have the same path.
const top=(path,named)=>['[t]('+path+' "T")','[t](./'+path+' "T")','[t](</'+path+'> "T")','[[ '+path+' |t]]',
  '[[ ./'+path+' ]]','![[/'+path+' |300]]',...named?spell(names,path):[]].join('\r\n')+'\r\n';

const digest=data=>'sha256:'+hash('sha256',data,'hex');
function tree(root,dir=''){
  const found={};
  for(const e of readdirSync(join(root,dir),{withFileTypes:true})){
    if(e.name.startsWith('.'))continue;
    const path=dir+e.name;
    if(e.isDirectory())Object.assign(found,tree(root,path+'/'));
    else{
      const bytes=readFileSync(join(root,path)),text=bytes.toString();
      found[path]=Buffer.from(text).equals(bytes)?text:'base64:'+bytes.toString('base64');
    }
  }
  return found;
}
const refused=async(promise,code)=>assert.rejects(promise,e=>{assert.equal(e.code,code,e.message);return true;});

// ---------------------------------------------------------------- Node SDK
async function nodeStep({step,root,stateDir,state,done}){
  const {Collection}=await import('../.reference/helpers/runtime/packages/mdbase/dist-node/node/index.js');
  const first=!existsSync(join(root,'mdbase.yaml'));
  const db=first?await Collection.init(root,{name:'Spelled links',timezone:'UTC'},{stateDir}):
    await Collection.open(root,{stateDir,timezone:'UTC'});
  // Each durable document, its identity and its revision must match the disk.
  const observe=async()=>{
    const who=Object.fromEntries(Object.entries(state.ids).map(([name,id])=>[id,name]));
    const records={};
    for(const [name,id] of Object.entries(state.ids)){
      if(state.files?.includes(name))continue;
      const r=await db.get({id});
      assert.ok(r,name+' lost its identity');
      const text=readFileSync(join(root,r.path),'utf8');
      assert.equal(await db.document(r),text,r.path);
      assert.equal(r.revision,digest(text),r.path);
      const links=JSON.parse(JSON.stringify(await db.links(r)),(_,v)=>typeof v==='string'?who[v]??v:v);
      links.backlinks.sort(); // Otherwise in the order of random IDs.
      records[name]={path:r.path,revision:r.revision,links};
    }
    return records;
  };
  const move=async(name,to)=>{
    const r=await db.get({id:state.ids[name]});
    const saved=await db.rename(r,to,{ifRevision:r.revision,updateRefs:true});
    assert.equal(saved.id,r.id);
    assert.equal(existsSync(join(root,r.path)),false);
  };
  const steps={
    init:async()=>{
      mkdirSync(join(root,'_mdbase/types'),{recursive:true});
      writeFileSync(join(root,'_mdbase/types/refs.md'),type);
      await db.rescan();
      const docs={
        A:['Notes/A.md',page('Notes/B.md')],
        // The target also links to itself and to its neighbour.
        B:['Notes/B.md','# Self\n'+block('Notes/B.md')+'[a](A.md "T")\n[[ A |up]]\n![[ Notes/A |300]]\n'],
        Index:['Index.md',top('Notes/B.md',true)],
        // These take the name that B is given later, so a short name is ambiguous.
        near:['Notes/New.md','near [[B]]\n'],far:['Other/New.md','far [[ B ]]\n'],
      };
      const made=await db.batch(Object.values(docs).map(([path,document])=>({op:'create',path,document})));
      state={ids:Object.fromEntries(Object.keys(docs).map((name,i)=>[name,made[i].id])),
        first:made[0].revision,original:docs.A[1]};
    },
    folder:()=>move('B','Notes/Sub/C d.md'),
    edit:async()=>{
      const a=await db.get({id:state.ids.A}),b=await db.get({id:state.ids.B}),before=tree(root);
      await refused(db.update(a,{set:{title:'stale'},ifRevision:state.first}),'conflict');
      await refused(db.batch([{op:'rename',target:b,to:'Lost.md',updateRefs:true},
        {op:'create',path:'Index.md',body:'taken'}]),'conflict');
      assert.deepEqual(tree(root),before);
      // Links written now are moved by the other planner in the next step.
      await db.update(a,{set:{title:'Edited'},body:a.body+'More\n[t](<Sub/C d.md> "T")\n[t](Sub/C%20d.md "T")\n[[ C d | t ]]\n'
        +'[['+nbsp+'Notes/Sub/C d'+nbsp+']]\n![[ ./Sub/C d.md#^x |300]]\n',ifRevision:a.revision});
    },
    root:()=>move('B','New.md'),
    // Put the first document back, then let its unresolved links resolve again.
    restore:async()=>{
      const a=await db.get({id:state.ids.A});
      await db.replace(a,state.original,{ifRevision:a.revision});
      await move('B','Notes/B.md');
      assert.equal(readFileSync(join(root,'Notes/A.md'),'utf8'),state.original);
    },
    // Two identities move in one accepted mutation.
    pair:async()=>{
      const a=await db.get({id:state.ids.A}),b=await db.get({id:state.ids.B});
      await db.batch([{op:'rename',target:b,to:'Archive/'+nbsp+'Été.md',updateRefs:true},
        {op:'rename',target:a,to:'Archive/A.md',updateRefs:true}]);
    },
    finish:async()=>{
      const a=await db.get({id:state.ids.A});
      await db.update(a,{set:{title:'Done'},ifRevision:a.revision});
      // The last name began with a space that a short wiki link cannot keep.
      await move('B','Notes/Final.md');
    },
    verify:async()=>{
      const before=tree(root);
      await db.rescan();
      assert.deepEqual(tree(root),before);
    },
  };
  try{
    if(!first){
      // The stdio steps record no links and this API has no attachments.
      const plain=v=>Object.fromEntries(Object.entries(v).filter(([k])=>!state.files?.includes(k)).map(([k,r])=>
        [k,state.files?{path:r.path,revision:r.revision}:r]));
      assert.deepEqual(plain(await observe()),plain(state.records),'records changed between processes');
    }
    await steps[step]();
    state.records=await observe();
    assert.deepEqual(await db.status(),{holds:0,pending:0,unresolved:0});
    writeFileSync(done,JSON.stringify(state));
    // Leave without close after the answer: the other planner recovers.
    if(step==='folder'||step==='pair')process.kill(process.pid,'SIGKILL');
  }finally{await db.close();}
}

// ------------------------------------------------- SDK over the same store
// An unenrolled local Connect folder refuses uploads and ignores files on disk,
// but it accepts a file's descriptor. So the file has a durable identity, path
// and references here, and no bytes: its state stays `remote`.
const photo=Buffer.from([0,255,128,42,0,243,254,10]);
async function fileStep({step,root,stateDir,state,done,binary}){
  const sdk=await import('../.reference/sdk/node_modules/@mdbase-dev/sdk/dist/thin-client.js');
  const {openStdioFolder}=await import('../lib/stdio.mjs');
  if(step==='put'){
    mkdirSync(join(root,'_types'));
    writeFileSync(join(root,'mdbase.yaml'),config);
    writeFileSync(join(root,'_types/refs.md'),type);
  }
  const host=await openStdioFolder(sdk,root,{binary,stateDir,apply:true});
  const c=host.client,ids=state.ids,opts={include:{document:true}};
  // Sorted plain values, comparable between clones and between processes.
  const plain=r=>JSON.parse(JSON.stringify(r,(_,v)=>typeof v==='bigint'?Number(v):v instanceof Map?Object.fromEntries(v):v));
  const receipts={};
  const note=async(name,write)=>{
    await write.confirmed;
    receipts[name]=plain(await c.receipt(write.mutationId??state.mutations[name]));
  };
  const movePhoto=async(name,to)=>{
    const file=await c.files.get(ids.photo);
    state.views[name]={file:{...file},to};
    await note(name,await c.files.move(file,to,{ifRevision:file.digest,updateRefs:true,mutationId:state.mutations[name]}));
  };
  const steps={
    put:async()=>{
      ids.photo=sdk.uuidv7();
      const plainHash=digest(photo);
      await note('put',await c.submit([{kind:'file_put',id:ids.photo,path:'Notes/photo.png',blob:{plainHash,
        size:photo.length,blobId:Buffer.from(plainHash.slice(7),'hex'),idEpoch:1,partSize:8388608}}],{mutationId:state.mutations.put}));
      const docs={A:['Notes/A.md',page('Notes/photo.png',false)],Index:['Index.md',top('Notes/photo.png',false)],
        B:['Notes/B.md','[s](B.md "T") [[ Notes/B |me]]\n']};
      for(const name of Object.keys(docs))ids[name]=sdk.uuidv7();
      await note('create',await c.submit(Object.entries(docs).map(([name,[path,document]])=>
        ({kind:'create',id:ids[name],path,document})),{mutationId:state.mutations.create}));
    },
    folder:()=>movePhoto('folder','Notes/Sub/my photo.png'),
    replay:async()=>{
      // The other planner accepted this mutation. A retry returns its receipt
      // and appends nothing.
      const before=tree(root),{cursor}=await c.changes();
      const {file,to}=state.views.folder,mutationId=state.mutations.folder;
      assert.deepEqual(plain(await c.receipt(mutationId)),state.receipts.folder);
      await (await c.files.move(file,to,{ifRevision:file.digest,updateRefs:true,mutationId})).confirmed;
      assert.deepEqual(plain(await c.receipt(mutationId)),state.receipts.folder);
      assert.deepEqual((await c.changes({cursor})).changes,[]);
      assert.deepEqual(tree(root),before);
      const b=await c.get(ids.B);
      await note('record',await c.rename(b,'Deep/B two.md',{mutationId:state.mutations.record,updateRefs:true}));
    },
    root:()=>movePhoto('root','photo.png'),
    edit:async()=>{
      const a=await c.get(ids.A,opts);
      await note('edit',await c.submit([{kind:'document',id:ids.A,ifRevision:a.revision,
        new:{path:a.path,doc:a.document+'![[ ../photo.png |300]]\n[t](../photo.png "T")\n[[ photo.png ]]\n'}}],
      {mutationId:state.mutations.edit}));
    },
    last:()=>movePhoto('last','Art/'+nbsp+'photo.png'),
    check:async()=>{
      for(const [name,receipt] of Object.entries(state.receipts)){
        assert.deepEqual(plain(await c.receipt(state.mutations[name])),receipt,name);
      }
    },
  };
  const observe=async()=>{
    const records={};
    for(const name of Object.keys(ids)){
      if(name==='photo'){
        const f=await c.files.get(ids.photo);
        assert.equal(f.digest,digest(photo));
        assert.equal(f.state,'remote');
        records.photo={path:f.path,revision:f.digest};
        continue;
      }
      const r=await c.get(ids[name],opts);
      assert.equal(r.document,readFileSync(join(root,r.path),'utf8'),r.path);
      assert.equal(r.revision,digest(r.document),r.path);
      records[name]={path:r.path,revision:r.revision};
    }
    return records;
  };
  try{
    if(state.records)assert.deepEqual(await observe(),state.records,'records changed between processes');
    await steps[step]();
    state.records=await observe();
    Object.assign(state.receipts,receipts);
    writeFileSync(done,JSON.stringify(state));
  }finally{await host.close();}
}

// ------------------------------------------------------------- comparison
const killed=(kind,step)=>kind==='node'&&(step==='folder'||step==='pair');
const quiet=['verify','check'],control=process.argv.includes('--control');
function visit(planner,{kind,step,dir,state}){
  const root=join(dir,'notes'),done=join(dir,'answer.json'),log=join(dir,'planner.tsv');
  mkdirSync(root,{recursive:true});
  for(const f of [done,log])rmSync(f,{force:true});
  const env={...process.env,MDBASE_NATIVE:hosts[planner].addon};
  for(const key of ['MDBASE_PLANNER_TARGET','MDBASE_PLANNER_LOG','LD_LIBRARY_PATH','LD_PRELOAD'])delete env[key];
  if(planner==='blood')env.MDBASE_PLANNER_LOG=log;
  if(planner==='blood'&&control)env.MDBASE_PLANNER_TARGET='rust';
  const child=spawnSync(process.execPath,['--no-warnings',script,'--child'],{env,encoding:'utf8',timeout:60000,
    input:JSON.stringify({kind,step,root,stateDir:join(dir,'state'),state,done,binary:hosts[planner].stdio})});
  if(child.error)throw child.error;
  const label=[planner,kind,step].join(' ');
  if(killed(kind,step))assert.equal(child.signal,'SIGKILL',label+'\n'+child.stderr);
  else{
    assert.equal(child.status,0,label+'\n'+(child.stderr||child.signal));
    // Columns 1-6: submit, head and recovery calls, then their Blood time.
    if(planner==='blood'&&!quiet.includes(step)){
      const rows=existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(x=>x.split('\t').map(Number)):[];
      assert.ok(rows.some(r=>r[1]>0&&(control?r[4]===0:r[4]>0)),label+' did not use the expected planner');
    }
  }
  return JSON.parse(readFileSync(done,'utf8'));
}
const seen=(dir,state)=>({tree:tree(join(dir,'notes')),
  records:state.records,receipts:Object.fromEntries(Object.entries(state.receipts??{}).map(([k,r])=>[k,[r.state,r.problem?.code??null]]))});

function differences(before,want,got,where){
  const out=[];
  for(const path of new Set([...Object.keys(want.tree),...Object.keys(got.tree)])){
    const [w,g]=[want.tree[path],got.tree[path]];
    if(w===g)continue;
    if(w===undefined||g===undefined){out.push({...where,path,stock:w===undefined?'absent':'present',blood:g===undefined?'absent':'present'});continue;}
    const a=w.split('\n'),b=g.split('\n');
    // A moved record has another path, so match its old lines by identity.
    const name=Object.keys(want.records).find(k=>want.records[k].path===path);
    const old=before.tree[before.records?.[name]?.path]?.split('\n')??[];
    for(let i=0;i<Math.max(a.length,b.length);i++)if(a[i]!==b[i])out.push({...where,path,line:i+1,
      before:old.length===a.length?old[i]:undefined,stock:a[i],blood:b[i]});
  }
  const rest=v=>Object.fromEntries(Object.entries(v.records).map(([k,r])=>[k,[r.path,r.links]]));
  for(const [field,w,g] of [['records',rest(want),rest(got)],['receipts',want.receipts,got.receipts]]){
    try{assert.deepEqual(g,w);}
    catch{out.push({...where,path:field,stock:w,blood:g});}
  }
  return out;
}

const plans={
  records:['init','folder','edit','root','restore','pair','finish','verify'].map(s=>['node',s]),
  // Finish an attachment history in the Node addon, which shares the store.
  files:[...['put','folder','replay','root','edit','last','check'].map(s=>['stdio',s]),['node','verify']],
};
const show=s=>s===undefined?'(none)':JSON.stringify(s).replaceAll(nbsp,'\\u00a0').slice(0,400);

async function main(){
  const flags=process.argv.slice(2),stock=flags.includes('--stock');
  const out=flags.includes('--json')?resolve(flags[flags.indexOf('--json')+1]):null;
  const artifacts=[...Object.values(hosts.rust),...stock?[]:[...Object.values(hosts.blood),at('build/libmdbase.so')]];
  const prints=()=>artifacts.map(f=>digest(readFileSync(f)).slice(7,23)+'  '+f.slice(home.length+1));
  const started=prints();
  console.log(started.join('\n'));
  const {uuidv7}=await import('../.reference/sdk/node_modules/@mdbase-dev/sdk/dist/thin-client.js');
  const work=mkdtempSync(resolve(process.env.MDBASE_TEST_DIR??at('build'),'switch-links-'));
  const found=[],failures=[];
  let steps=0,compared=0,moved=0;
  try{
    for(const [plan,list] of Object.entries(plans)){
      const seed=()=>plan==='records'?{}:{ids:{},files:['photo'],receipts:{},views:{},
        mutations:Object.fromEntries(['put','create','folder','record','root','edit','last'].map(k=>[k,uuidv7()]))};
      const run=(name,choose,oracle)=>{
        const dir=join(work,plan+'-'+name),history=[];
        let state=seed(),before={tree:{}};
        for(const [n,[kind,step]] of list.entries()){
          const planner=choose(n),label=[plan,name,step].join('/');
          let want;
          if(planner==='blood'||oracle){
            const clone=dir+'-clone';
            if(existsSync(dir))cpSync(dir,clone,{recursive:true,preserveTimestamps:true});
            want=seen(clone,visit('rust',{kind,step,dir:clone,state}));
            rmSync(clone,{recursive:true,force:true});
          }
          state=visit(planner,{kind,step,dir,state});
          const got=seen(dir,state);
          steps++;
          if(want){compared++;found.push(...differences(before,want,got,{step:label}));}
          history.push(before=got);
        }
        return history;
      };
      const pure=run('stock',()=>'rust',stock);
      const old=pure[0].tree['Notes/A.md'].split('\n'),next=pure[1].tree['Notes/A.md'].split('\n');
      moved+=old.filter((line,i)=>line!==next[i]).length;
      // Literal results of stock Rust, so an inert oracle cannot pass.
      const to=plan==='records'?'Sub/C%20d.md':'Sub/my%20photo.png',full=plan==='records'?'Notes/Sub/C d.md':'Notes/Sub/my photo.png';
      for(const line of ['[t]('+to+')','[t](<'+to.replace('%20',' ')+'>)','[['+full+']]','![['+full+'| 300 ]]'])assert.ok(next.includes(line),line);
      assert.ok(next.includes(spell(['`[[ NAME ]]`'],plan==='records'?'Notes/B.md':'Notes/photo.png')[0]));
      if(stock)continue;
      for(const first of ['rust','blood']){
        const local=found.length;
        try{
          const other=first==='rust'?'blood':'rust';
          const history=run(first+'-first',n=>n%2?other:first,false);
          // A clean mixed history must also equal the pure one at every step.
          if(found.length===local)for(const [n,got] of history.entries())
            found.push(...differences(pure[n-1]??{tree:{}},pure[n],got,{step:[plan,first+'-first',list[n][1],'against pure stock'].join('/')}));
        }catch(error){failures.push(plan+' '+first+'-first: '+error.message);}
      }
    }
    if(!stock)assert.deepEqual(prints(),started,'an artifact was rebuilt during this run; run it again');
  }finally{rmSync(work,{recursive:true,force:true});}
  // One entry per spelling. --json keeps every place.
  const groups=new Map();
  for(const d of found){
    const key=JSON.stringify([d.before,d.stock,d.blood]);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(d);
  }
  for(const [d,...more] of groups.values())console.log(['',d.step+'  '+d.path+(d.line?':'+d.line:'')+(more.length?'  (and '+more.length+' more)':''),
    ...d.before===undefined?[]:['  before '+show(d.before)],'  stock  '+show(d.stock),'  blood  '+show(d.blood)].join('\n'));
  for(const f of failures)console.log('\nFAILED '+f);
  if(out)writeFileSync(out,JSON.stringify({artifacts:started,differences:found,failures},null,1)+'\n');
  console.log('\n'+[steps+' steps',compared+' compared with stock on a clone',moved+' links rewritten by the first moves',
    found.length+' differences in '+groups.size+' forms',failures.length+' failed histories'].join(', '));
  if(found.length||failures.length)process.exitCode=1;
}

if(process.argv[2]==='--child'){
  const args=JSON.parse(readFileSync(0,'utf8'));
  await (args.kind==='node'?nodeStep:fileStep)(args);
}else await main();
