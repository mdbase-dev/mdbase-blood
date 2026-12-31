// Project the distinct observable crash states of the bounded protocol
// onto the shipped recovery code. Use the actual writer to make the pins,
// manifest and SQLite decision. Never synthesize a token or edit a manifest.
import assert from 'node:assert/strict';
import {copyFileSync,existsSync,linkSync,lstatSync,readFileSync,readdirSync,renameSync,
  rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {path,database,journal,use,fixture,snapshot,kill,evidence,check} from '../test/publication-fixture.mjs';

const log=readFileSync(process.argv[2],'utf8');
const inputs=[...log.matchAll(/\bpublication-state ([\w-]+) ([\w-]+) ([\w-]+) ([\w-]+) (keep|undo|refuse)\b/g)];
const count=Number(log.match(/\bpublication-count (\d+)\b/)?.[1]);
assert(count>0);
assert.equal(inputs.length,count);
assert.equal(new Set(inputs.map(m=>m.slice(1,5).join('/'))).size,count);
const inode=file=>lstatSync(file,{bigint:true}).ino;
const describe=file=>{
  const {mode,nlink}=lstatSync(file);
  return {inode:inode(file),mode,nlink,bytes:readFileSync(file)};
};

function observe(root){
  const dir=journal(root);
  return {live:existsSync(path(root))?describe(path(root)):null,
    files:readdirSync(dir).sort().map(name=>[name,describe(join(dir,name))]),
    state:snapshot(root)};
}

function arrange({root,initial},token,live,old,pin){
  const db=database(root), note=path(root), dir=journal(root);
  const backup=join(dir,'0.old'), staged=join(dir,'0.new');
  // Foreign means a different inode carrying a genuine earlier copy.
  if(token==='copy')copyFileSync(db,db+'.copy');
  kill(root,'standalone',token==='committed'?'identity':'install-0');
  if(token==='aborted')kill(root,'standalone','recovery-unlink',true);
  evidence(root);
  if(token==='copy'){
    const prior=inode(db);
    renameSync(db+'.copy',db);
    assert.notEqual(inode(db),prior);
  }
  const decision=snapshot(root);
  assert.equal(decision.token===initial.token,token==='prior'||token==='copy');
  assert.equal(decision.rows[0].revision===initial.rows[0].revision,token!=='committed');
  assert.equal(existsSync(note),token!=='aborted');
  assert.notEqual(inode(backup),inode(staged));
  if(existsSync(note)){
    assert.equal(inode(note),inode(staged));
    unlinkSync(note);
  }
  // Equal file labels mean hard links to one inode. Preserve real file
  // identities even when the crash loses the pin but leaves the live name.
  const external=join(root,'.outside');
  if(old==='outside'||live==='outside')writeFileSync(external,'different file\n',{mode:0o600});
  const sources={old:backup,new:staged,outside:external};
  for(const key of ['old','new']){
    if([live,old,pin].includes('edited-'+key))writeFileSync(sources[key],'editor changed '+key+'\n');
  }
  const origin=label=>label.replace(/^edited-/,'');
  if(live!=='none')linkSync(sources[origin(live)],note);
  if(origin(old)!=='old'){
    unlinkSync(backup);
    if(old!=='none'){
      assert.equal(old,'outside');
      linkSync(external,backup);
    }
  }
  if(pin==='none')unlinkSync(staged);
  else assert.equal(origin(pin),'new');
  rmSync(external,{force:true});
  for(const [label,file] of [[live,note],[old,backup],[pin,staged]]){
    const n=[live,old,pin].filter(v=>v===label).length;
    if(label==='none')assert(!existsSync(file));
    else assert.equal(lstatSync(file).nlink,n);
  }
  return decision;
}

const hosts=process.argv.length>3?process.argv.slice(3):['wasm','standalone'];
for(const backend of hosts){
  assert(['wasm','native','standalone'].includes(backend));
  const results={undo:0,keep:0,refuse:0};
  for(const [line,token,live,old,pin,action] of inputs){
    try{
      await fixture('standalone','delete',async f=>{
        const {root}=f;
        const atDeath=arrange(f,token,live,old,pin);
        if(action==='refuse'){
          const before=observe(root);
          await assert.rejects(use(backend,root,()=>{}),/transaction|conflict|changed|modified|journal|unsafe/i);
          assert.deepEqual(observe(root),before);
        }else{
          const done=await check(f,backend,action==='keep');
          assert.equal(done.token===atDeath.token,token!=='prior');
          assert.deepEqual(await check(f,backend,action==='keep'),done);
        }
      });
      results[action]++;
    }catch(cause){
      throw new Error(backend+' disagrees with '+line,{cause});
    }
  }
  for(const n of Object.values(results))assert(n>0);
  console.log(backend,count,'modeled publication recoveries',results);
}
