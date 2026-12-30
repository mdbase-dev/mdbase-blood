// Run a native Blood consumer over an actual disposable collection.
// Node only supplies fixtures, validates bytes and summarizes timings.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';

for(const size of (process.argv.length>2?process.argv.slice(2):[1000,10000]).map(Number)) {
  assert(Number.isSafeInteger(size)&&size>=100&&size<=49998);
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','blood-gui-'));
  try{
    const token=randomBytes(16).toString('hex');
    const source=i=>'---\ntype: task\nid: tsk-'+String(i).padStart(6,'0')+'\ntitle: Task '+i+'\nstatus: '+(i%4?'open':'done')+'\n---\n# Meeting\n\nSee [[Intro]]. #work/daily\n'+(i===1?'fixture='+token+'\n':'')+(i%100===0?'LÖWE Cup\n':'');
    mkdirSync(join(root,'tasks'));
    mkdirSync(join(root,'_types'));
    writeFileSync(join(root,'mdbase.yaml'),'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n');
    writeFileSync(join(root,'_types/task.md'),readFileSync('examples/tasks/_types/task.md','utf8').split('lifecycle:\n')[0]+'---\n');
    for(let i=1;i<=size;i++)writeFileSync(join(root,'tasks/tsk-'+String(i).padStart(6,'0')+'.md'),source(i));
    const child=spawnSync('build/blood/notes-bench',[root,token],{encoding:'utf8',timeout:240000});
    if(child.error)throw child.error;
    assert.equal(child.status,0,(child.signal||'')+' '+child.stderr+' '+child.stdout);
    const data=Map.groupBy(child.stdout.trim().split('\n').map(line=>line.split(' ')),row=>row[0]);
    const totals={};
    for(const [key,rows] of data){
      const measurements=rows.map(row=>Number(row[1]));
      if(key==='count'){assert.deepEqual(measurements,[size]);continue;}
      if(measurements.length===5)measurements.shift();
      totals[key]=measurements.sort((a,b)=>a-b)[Math.floor(measurements.length/2)]/1000;
    }
    assert.deepEqual(Object.keys(totals),['open','read','lookup','query','search','tags','poll','refresh','preview','commit','query_after_edit']);
    assert.equal(readFileSync(join(root,'tasks/tsk-000001.md'),'utf8'),source(1).replace('status: open','status: done'));
    console.log('Native Blood client',size,'tasks, median milliseconds',JSON.stringify(totals));
  }finally{rmSync(root,{recursive:true,force:true});}
}
