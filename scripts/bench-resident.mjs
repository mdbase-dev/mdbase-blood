// Compare warm requests back-to-back in two resident folder hosts.
// Calls are sequential. Flip which host goes first on every pair.
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {loadavg} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {fixture} from './folder-fixture.mjs';

const {positionals,values}=parseArgs({allowPositionals:true,options:{
  rounds:{type:'string',default:'16'},queries:{type:'string',default:'24'},
  backend:{type:'string',default:'native'},vault:{type:'boolean'},size:{type:'string',default:'1000'},
}});
const n=Number(values.rounds),q=Number(values.queries),backend=values.backend;
assert(['native','wasm','standalone'].includes(backend));
assert.equal(positionals.length,2,'Give two build directories');
assert(Number.isSafeInteger(n)&&n>=4&&n<=100&&n%2===0,'Use an even round count');
assert(Number.isSafeInteger(q)&&q>=2&&q<=1000&&q%2===0,'Use an even query count');
const roots=positionals.map(p=>realpathSync(p));
assert.notEqual(...roots);
const filesUsed=backend==='standalone'?['mdbase-local']:backend==='native'?['mdbase']:['mdbase.wasm','mdbase'];
const digest=bytes=>hash('sha256',bytes,'hex');
const fingerprints=()=>roots.map(root=>filesUsed.map(f=>digest(readFileSync(join(root,'build',f)))));
const initial=fingerprints();
const {files,tasks}=fixture(values);
const target='tasks/tsk-000001.md';
const single={types:['task'],where:'id == "tsk-000001"',limit:25,order_by:[{field:'file.path',direction:'asc'}]};
const page={...single,where:'status == "open"',order_by:[{field:'title',direction:'asc'},...single.order_by]};
const log=row=>console.log(JSON.stringify(row));
const rounded=x=>+x.toFixed(3);
const median=xs=>{
  const a=xs.toSorted((a,b)=>a-b),i=a.length>>1;
  return rounded((a[i]+a[(a.length-1)>>1])/2);
};
const rows=[],fields=['lookup','filter','save'];
const parent=process.env.MDBASE_TEST_DIR??process.env.BLOOD_CACHE_DIR??'build';
const dir=resolve(mkdtempSync(join(parent,'alternating-')));
const clients=[];
async function open(root,index){
  const {Collection}=await import(pathToFileURL(join(root,'lib/local.mjs')));
  const folder=join(dir,String(index));
  for(const d of new Set(Object.keys(files).map(dirname)))mkdirSync(join(folder,d),{recursive:true});
  for(const [name,text] of Object.entries(files))writeFileSync(join(folder,name),text);
  const db=await Collection.open(folder,{backend});
  const client={db,folder,index};
  clients.push(client);
  client.current=await db.get(target);
  assert.equal(client.current.revision,'sha256:'+digest(files[target]));
}
async function request(c,what,title){
  const {db,current}=c;
  if(what==='save'){
    assert.notEqual(current.frontmatter.title,title);
    const t=performance.now();
    c.current=await db.update(current,{set:{title}});
    const elapsed=performance.now()-t;
    const text=readFileSync(join(c.folder,target),'utf8');
    assert.equal(c.current.revision,'sha256:'+digest(text));
    assert.notEqual(current.revision,c.current.revision);
    assert.equal(c.current.frontmatter.title,title);
    assert.equal(c.current.id,current.id);
    return [elapsed,digest(text.replace(/^dateModified: .*$/m,'dateModified: CLOCK'))];
  }
  const lookup=what==='lookup';
  const t=performance.now();
  const records=(await db.query(lookup?single:page)).records;
  const elapsed=performance.now()-t;
  assert.equal(records.length,lookup?1:Math.min(25,values.vault?25:tasks-Math.floor(tasks/4)));
  if(lookup)assert.equal(records[0].path,target);
  return [elapsed,records.map(r=>{
    if(r.path===target){
      assert.equal(r.id,current.id);
      assert.equal(r.revision,current.revision);
      return [r.path,r.frontmatter.title];
    }
    return [r.path,r.frontmatter.title,r.revision];
  })];
}
async function measure(round){
  const measured=clients.map(()=>({lookup:[],filter:[],save:[]}));
  const load=rounded(loadavg()[0]);
  for(const field of fields){
    const reps=field==='save'?1:q;
    for(let i=0;i<reps;i++){
      const order=(i+round)%2?clients:clients.toReversed();
      let expected;
      for(const c of order){
        const [ms,shape]=await request(c,field,round%2?'Bench A':'Bench B');
        if(expected!==undefined)assert.deepEqual(shape,expected);
        expected=shape;
        measured[c.index][field].push(ms);
      }
    }
  }
  if(!round)return;
  const row={type:'sample',round,load};
  for(const field of fields)row[field]=measured.map(times=>median(times[field]));
  log(row);
  rows.push(row);
}
try{
  log({type:'settings',roots,initial,backend,n,q,tasks});
  for(const [index,root] of roots.entries())await open(root,index);
  for(let i=0;i<=n;i++)await measure(i);
  assert.deepEqual(fingerprints(),initial);
  const loads=rows.map(r=>r.load);
  for(const key of fields){
    const delta=rows.map(r=>r[key][1]-r[key][0]);
    const [old,next]=clients.map(c=>median(rows.map(r=>r[key][c.index])));
    log({type:'summary',key,old,next,pairedDelta:median(delta),faster:delta.filter(x=>x<0).length,
      n,load:[Math.min(...loads),Math.max(...loads)]});
  }
}finally{
  try{for(const c of clients)await c.db.close();}
  finally{rmSync(dir,{recursive:true,force:true});}
}
