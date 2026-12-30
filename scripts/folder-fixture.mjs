// Build a disposable input in memory. Never open the source folder for writing.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {nativeEngine,openDirectory,migrationPlan,nextFiles} from 'mdbase-blood/node';

export function fixture(values) {
  if(values.vault) {
    const engine=nativeEngine();
    const root=process.env.MDBASE_TEST_VAULT??'../mdbase-test-vault';
    const summary=JSON.parse(readFileSync(join(root,'VAULT_SUMMARY.json')));
    assert.deepEqual([summary.seed,summary.total_content_notes,summary.type_files],[20260224,10000,17]);
    const files=openDirectory(engine,root).files;
    const options={replace_random:'uuid'};
    const review=migrationPlan(engine,files,options);
    assert.equal(review.valid,true);
    const plan=migrationPlan(engine,files,{...options,mode:'apply',review});
    assert.equal(plan.valid,true);
    const upgraded=nextFiles(files,plan);
    // Skip the backup and fixture metadata when building the disposable copies.
    const data=Object.fromEntries(Object.entries(upgraded).filter(([k])=>k==='mdbase.yaml'||k.endsWith('.md')));
    assert.equal(Object.keys(data).length,10018);
    return {files:data,tasks:4200};
  }
  const tasks=Number(values.size);
  assert.ok(Number.isSafeInteger(tasks)&&tasks>=2&&tasks<=50000);
  const files={
    'mdbase.yaml':'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n',
    '_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8').split('lifecycle:\n')[0]+'---\n',
  };
  for(let n=1;n<=tasks;n++){
    const id='tsk-'+String(n).padStart(6,'0');
    const status=n%4===0?'done':'open';
    files['tasks/'+id+'.md']='---\ntype: task\nid: '+id+'\ntitle: Task '+n+'\nstatus: '+status+'\n---\n# Heading\n\nSee [[Intro]].\n';
  }
  return {files,tasks};
}
