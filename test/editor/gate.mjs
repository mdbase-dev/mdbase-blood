// Run the original files. Keep the six intentional, local fixture differences
// visible and require the exact test name and failure. Never filter one out.
import {spawnSync} from 'node:child_process';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {basename,relative,resolve} from 'node:path';
import assert from 'node:assert/strict';

const batches={
  rooms:['src/note-room.test.tsx'],
  root:['src/SdkEditorRoot.test.tsx'],
  gateway:['src/native-gateway.test.ts'],
  app:['src/App.native-gateway.test.tsx','src/SdkEditorRoot.unsynced.test.tsx','src/SettingsView.test.tsx','src/i18n/LanguageSetting.test.tsx'],
  uploads:['src/attachment-access.test.tsx','src/AttachmentUpload.test.tsx'],
  files:['src/native-file-download.test.ts','src/native-file-preview-gateway.test.ts','src/native-popup-lifetime.test.ts'],
  comments:['src/note-comments.test.ts','src/use-note-comments.test.tsx'],
};
const counts={rooms:81,root:137,gateway:53,app:29,uploads:39,files:83,comments:20};
const gateway='src/native-gateway.test.ts';
const mismatch=[
  [batches.rooms[0],'both Editors show the last crossing write of one field',/expected 'Second' to be 'First'/],
  [gateway,'falls back to names-only when the replica cannot describe definitions',/expected \[ \{ name: 'note', …\(5\) \} \] to deeply equal \[ \{ name: 'note', …\(3\) \} \]/],
  ...['stale','expired'].map(name=>[gateway,'discards partial search results and restarts on cursor_'+name,
    /expected \[\] to deeply equal \[ 'notes\/ideas.md', 'notes\/plan.md' \]/]),
  [gateway,'creates a type create-only and saves edits only over the revision that was opened',/^MdbaseError: invalid_record/],
  [gateway,'installs a reviewed type pack through the SDK plan as one confirmed guarded write',/^Error: \{"mutation":"[\da-f-]+","state":"rejected","problem":\{"code":"invalid_record"\}\}/],
];
const [backend='wasm',...selection]=process.argv.slice(2);
assert.ok(['wasm','native','embedded','reference'].includes(backend));
const groups=selection.length?selection:Object.keys(batches);
for(const group of groups)assert.ok(batches[group],'Unknown Editor group '+group);
const env={...process.env,MDBASE_EDITOR_BACKEND:backend,MDBASE_EDITOR_REFERENCE:backend==='reference'?'1':'0',NO_COLOR:'1'};
delete env.FORCE_COLOR;
const directory=resolve('../../build/editor-checks',backend);
mkdirSync(directory,{recursive:true});
const wanted=new Map(backend==='reference'?[]:mismatch.filter(([file])=>groups.some(group=>batches[group].includes(file)))
  .map(([file,title,pattern])=>[file+' > '+title,pattern]));
const list=path=>JSON.parse(readFileSync(path,'utf8'));
function invoke(name,args,output){
  const file=directory+'/'+name+'.log';
  rmSync(output,{force:true});
  const child=spawnSync('node_modules/.bin/vitest',[...args,'--maxWorkers=1','--no-file-parallelism'],
    {env,encoding:'utf8',maxBuffer:64*1024*1024});
  const log=[child.stdout,child.stderr].join('\n');
  writeFileSync(file,log);
  if(child.error)throw child.error;
  assert.ok(!child.signal&&[0,1].includes(child.status),'Vitest stopped '+(child.signal??child.status)+' in '+file);
  assert.doesNotMatch(log,/Unhandled (?:Errors|Exception|Rejection)|Errors\s+\d+ errors?/i,file);
  return {status:child.status,report:list(output),file};
}
function escape(name){return name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
const seen=new Set(),failed=[];
for(const group of groups){
  const paths=batches[group];
  const previous=seen.size;
  const slices=[];
  if(group==='rooms'||group==='root'){
    const path=directory+'/'+group+'-list.json';
    const {report,status}=invoke(group+'-list',['list',...paths,'--json='+path],path);
    assert.equal(status,0);
    const names=report.map(test=>test.name.split(' > ').at(-1));
    assert.equal(new Set(names).size,counts[group]);
    const size=group==='rooms'?16:35;
    for(let i=0;i<names.length;i+=size)slices.push(names.slice(i,i+size));
  }else slices.push(null);
  for(const [i,slice] of slices.entries()){
    const label=group+'-'+(i+1),output=directory+'/'+label+'.json';
    const args=['run',...paths,'--testTimeout=60000','--reporter=default','--reporter=json','--outputFile='+output];
    if(slice)args.push('--testNamePattern','(?:^| )(?:(?:'+slice.map(escape).join(')|(?:')+'))$');
    const {report,status,file}=invoke(label,args,output);
    const remaining=new Set(slice);
    const executed=[];
    let failures=0;
    for(const suite of report.testResults){
      const path=relative(process.cwd(),suite.name);
      assert.ok(paths.includes(path),file);
      for(const row of suite.assertionResults){
        if(slice&&!slice.includes(row.title)){
          assert.ok(row.status==='skipped'||row.status==='pending',row.fullName);
          continue;
        }
        const key=path+' > '+row.title;
        if(slice)assert.ok(remaining.delete(row.title),key);
        assert.ok(!seen.has(key),key);
        seen.add(key);
        if(row.status==='failed'){
          failures++;
          const error=row.failureMessages?.[0]??'';
          if(!wanted.has(key)||row.failureMessages.length!==1||!wanted.get(key).test(error)){
            console.error(error.slice(0,420));
            throw Error('Unexpected failure in '+key+' (see '+file+')');
          }
          console.log('Known difference in '+basename(path)+' — '+row.title);
          failed.push(key);
          wanted.delete(key);
        }else assert.equal(row.status,'passed',key+' in '+file);
        executed.push(key);
      }
    }
    assert.equal(remaining.size,0,'Missing tests in '+file);
    assert.equal(failures,report.numFailedTests,file);
    assert.equal(executed.length-failures,report.numPassedTests,file);
    assert.equal(status,failures?1:0,file);
    assert.equal(report.success,!failures,file);
    console.log(backend+' '+label+'   '+(executed.length-failures)+'/'+executed.length+' passed');
  }
  assert.equal(seen.size-previous,counts[group],group);
}
assert.deepEqual([...wanted.keys()],[],'Revisit changed fixture differences');
const summary={backend,groups,executed:seen.size,passed:seen.size-failed.length,differences:failed};
writeFileSync(directory+'/'+(selection.length?groups.join('-'):'all')+'.summary.json',JSON.stringify(summary,null,2)+'\n');
console.log('Editor '+backend+'   '+summary.passed+'/'+seen.size+' passed, '+failed.length+' known differences');
