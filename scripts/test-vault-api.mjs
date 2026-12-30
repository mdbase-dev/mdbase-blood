// The standalone consumer is compiled as a sibling package. Give the app
// a private folder and check the actual files from outside the engine.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';

const parent=mkdtempSync(join(process.env.MDBASE_TEST_DIR||tmpdir(),'blood-vault-'));
const root=join(parent,'books');
const text=name=>readFileSync(join(root,name),'utf8');
const sample={
  'Notes/A.md':'---\r\ntitle: header_only\r\ntags: [lab, lab/math]\r\n---\r\nCafé update by Ada Lovelace. [[B]] #lab/math\r\n',
  'Notes/B.md':'# Ada Lovelace\n\n#lab\n',
  'Empty.md':'',
  'Work.base':'views:\n  - name: By title\n    type: table\n',
  'nested/mdbase.yaml':'invalid: [ignored',
  'nested/private.md':'Private',
};
function run(name,args=[],code=0){
  const bin=resolve('build/blood/'+name);
  const child=spawnSync(bin,[root,...args],{encoding:'utf8',timeout:45_000});
  if(child.error)throw child.error;
  assert.equal(child.status,code,(child.signal||'')+' '+child.stderr+' '+child.stdout);
  return child.stdout;
}
try{
  for(const path of ['Notes','nested'])mkdirSync(join(root,path),{recursive:true});
  for(const [path,doc] of Object.entries(sample))writeFileSync(join(root,path),doc);
  const move=JSON.stringify({op:'rename',from:'Notes/B.md',to:'Notes/Renamed.md',update_refs:true});
  const preview=JSON.parse(run('notes-cli',[move]));
  assert.equal(preview.valid,true);
  assert.equal(Object.keys(preview.changes).length,3);
  assert.equal(JSON.parse(run('notes-cli')).results[0].paths.length,3);
  assert.equal(JSON.parse(run('notes-cli',['{"op":"read","path":"none.md"}'],1)).valid,false);
  run('notes-cli',['{','--apply'],2);
  for(const [path,doc] of Object.entries(sample))assert.equal(text(path),doc);
  run('notes-checks');
  assert.equal(text('nested/private.md'),'Private');
  assert.equal(text('nested/mdbase.yaml'),sample['nested/mdbase.yaml']);
  assert.equal(text('extra.md'),'edited\n');
  assert.equal(text('Notes/Renamed.md'),sample['Notes/B.md']);
  assert.match(text('Notes/A.md'),/done: true\r\n/);
  assert.match(text('Notes/A.md'),/\[\[Renamed\]\]/);
  assert.equal(text('_types/example.txt'),'asset');
  assert.match(text('Again.md'),/new body/);
  for(const path of ['../outside.base','Empty.md','_types/bad.md','Notes/B.md','mdbase.yaml'])
    assert(!existsSync(join(root,path)),path);
  const final=JSON.parse(run('notes-cli',[JSON.stringify({op:'delete',path:'Again.md'}),'--apply']));
  assert.deepEqual(final.written,['Again.md']);
  assert(!existsSync(join(root,'Again.md')));
  assert(!readdirSync(root).some(p=>p.startsWith('.mdbase-blood-')));
  console.log('Blood package client passed. Independent query, preview, commit, refusal, disk conflict, rename, external edit, setup and reopen checks.');
}finally{
  rmSync(parent,{recursive:true,force:true});
}
