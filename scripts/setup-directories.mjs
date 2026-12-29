// Cross-CLI setup rehearsal for local mdbase app declarations. Inputs stay
// outside the collection, and the script only edits its own disposable tree.
import {readFileSync,writeFileSync,rmSync,mkdirSync,mkdtempSync,readdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';

const text=p=>readFileSync(p,'utf8');
const example='examples/setup';
const inputs=process.argv.slice(2);
const apps=(inputs.length?inputs:[join(example,'reading.json')]).map(file=>({...JSON.parse(text(file)),file}));
const tasknotes='dev.tasknotes.app';
const oldDir='.reference/runtime/crates/core/tests/tasknotes_upgrade/';
const hasTasks=apps.some(a=>a.id===tasknotes);
const basePath=hasTasks?'TaskNotes/Views/All.base':'Library.base';
const folder=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','applications-'));
const n=['build/mdbase'],w=[process.execPath,'bin/mdbase-blood.mjs'];
const save=(path,content)=>{
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,content);
};
function cli(route,dir,...args){
  const [exe,...host]=route;
  const {status,stderr,stdout,error}=spawnSync(exe,[...host,'-C',dir,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:16*1024*1024});
  if(error)throw error;
  assert.equal(status,0,[exe,args.join(' '),stderr,stdout.slice(0,440)].join(' '));
  return JSON.parse(stdout);
}
function taskFiles(){
  const stock=JSON.parse(text(oldDir+'rc20.json'));
  const docs={'mdbase.yaml':text(oldDir+'mdbase.yaml'),'_types/task.md':text(oldDir+'task.md')};
  for(const r of stock.manifest.resources){
    if(r.target.startsWith('_schemas/tasknotes/')||r.target==='_contracts/tasknotes.task/0.3.0-rc.6.md')
      docs[r.target]=stock.resources.find(d=>d.source===r.source).document;
  }
  return docs;
}
const count={directories:0,installs:0,repeated:0,backups:0,existingNotes:0,starters:0,edits:0,contractEdits:0};
function rehearse(order,upgrade){
  const dir=join(folder,String(++count.directories));
  const preserved={};
  const initial=upgrade?taskFiles():{};
  if(hasTasks) {
    preserved[basePath]='views:\n  - type: table\n    name: Tasks\n    order: [title, status]\n    filters:\n      and:\n        - file.hasTag("task")\n';
    for(let j=0;j<36;j++) {
      const title='Example '+j;
      preserved['Tasks/'+title+'.md']='---\ntitle: '+title+'\ntags: [task]\nstatus: '+(upgrade?'legacy-9':'open')+
        '\n'+(upgrade?'date_created':'dateCreated')+': "2025-10-04T08:00:00Z"\n'+(upgrade?'date_due':'due')+': "2026-02-01"\n---\n# '+title+'\n\nKeep the original text.\n';
    }
    count.existingNotes+=36;
  }else if(!inputs.length)preserved[basePath]=text(join(example,basePath));
  preserved['Notes/Start.md']='---\ntitle: Notes\n---\n# Local collection\n';
  for(const [file,source] of Object.entries({...initial,...preserved}))save(join(dir,file),source);
  const starters=hasTasks?[{path:'Tasks/Welcome.md',document:'---\ntags: [task]\ntitle: Welcome\nstatus: open\n---\n# Getting started\n'}]:
    inputs.length?[]:JSON.parse(text(join(example,'starters.json')));
  const file=join(folder,'records.json'),approval=join(folder,'approval.json');
  save(file,JSON.stringify(starters));
  let index=upgrade?1:0;
  for(const revisit of [false,true])for(const app of order){
    const [reviewer,installer]=index++%2?[w,n]:[n,w];
    const options=(app.id===tasknotes||!inputs.length)?['--records',file]:[];
    const r=cli(reviewer,dir,'assess-setup',app.file,...options);
    assert.ok(r.valid&&r.applicable,app.id+' '+JSON.stringify(r.review.packs.map(p=>[p.id,p.status])));
    if(revisit)assert.equal(r.status,'current',app.id+' '+JSON.stringify(r.operations).slice(0,174));
    save(approval,JSON.stringify(r));
    const commands=['apply-setup',app.file,'--review',approval,...options];
    const preview=cli(installer,dir,...commands);
    assert.deepEqual(preview.applied??[],[]);
    const result=cli(installer,dir,...commands,'--apply');
    assert.deepEqual(result.changes,preview.changes??{});
    assert.deepEqual(result.applied.sort(),Object.keys(result.changes).sort());
    assert.equal(result.results[0].assessment_digest,r.assessment_digest);
    if(revisit){
      assert.deepEqual(result.applied,[]);
      count.repeated++;
    }else{
      count.installs++;
      count.edits+=result.applied.length;
      const backups=result.applied.filter(x=>x.includes('.bak')||x.includes('backup'));
      count.backups+=backups.length;
      if(upgrade&&app.id===tasknotes)assert.equal(backups.length,3);
      for(const name of backups)assert.ok(Object.values(initial).includes(result.changes[name]),name);
      console.log(dir.split('/').at(-1),app.id,r.status,result.applied.length,'changes',backups.length,'backups');
      for(const [key,source] of Object.entries(result.changes))if(source!==null)assert.equal(text(join(dir,key)),source);
      if(app.id===tasknotes){
        for(const {path} of starters){
          const note=cli(reviewer,dir,'read',path);
          assert.equal(note.frontmatter.title,'Welcome');
          assert.match(note.frontmatter.id,/^[\da-f]{8}-[\da-f]{4}-4/);
        }
      }
    }
    for(const [key,source] of Object.entries(preserved))assert.equal(text(join(dir,key)),source,key);
    assert.ok(!readdirSync(dir).some(name=>name.startsWith('.mdbase-blood-')));
  }
  count.starters+=starters.length;
  const catalog=cli(n,dir,'catalog');
  assert.ok(catalog.valid);
  if(hasTasks||!inputs.length){
    const table=cli(w,dir,'base',basePath,'0');
    assert.equal(table.rows.length,hasTasks?37:2);
  }
  if(hasTasks){
    const key='Tasks/Example 0.md',contract='tasknotes.task@0.3.0-rc.7';
    const note=cli(w,dir,'get-contract',key,contract);
    assert.equal(note.fields.due,'2026-02-01');
    const date='2027-06-14T17:18';
    const edit=cli(n,dir,'update-contract',key,contract,JSON.stringify({due:date}),
      '--if-revision',note.revision,'--if-contract-digest',note.contract_digest,
      '--if-implementation-digest',note.implementation_digest,'--apply');
    assert.deepEqual(edit.applied,[key]);
    assert.equal(edit.results[0].frontmatter[upgrade?'date_due':'due'],date);
    assert.ok(!Object.hasOwn(edit.results[0].frontmatter,upgrade?'due':'date_due'));
    assert.equal(edit.results[0].body,'# Example 0\n\nKeep the original text.\n');
    assert.equal(cli(w,dir,'get-contract',key,contract).fields.due,date);
    for(const [file,source] of Object.entries(preserved))if(file!==key)assert.equal(text(join(dir,file)),source,file);
    count.contractEdits++;
  }
}
try{
  rehearse(apps,false);
  rehearse([...apps].reverse(),hasTasks);
  console.log(JSON.stringify(count));
}finally{
  rmSync(folder,{recursive:true,force:true});
}
