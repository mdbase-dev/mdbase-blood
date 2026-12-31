// Validate the complete paired output before extracting compact, portable
// tables. Run this before replacing any of the binaries in the comparison.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [, , filename, prefix]=process.argv;
assert(filename&&prefix,'node scripts/bench-report.mjs LOG OUTPUT_PREFIX');
const [settings,...lines]=readFileSync(filename,'utf8').trimEnd().split('\n').map(JSON.parse);
const {arms,rounds,args}=settings;
assert.equal(settings.type,'settings');
assert(Number.isSafeInteger(rounds)&&rounds>0&&arms.length>0);
const arg=name=>Number(args[args.indexOf(name)+1]);
const runs=arg('--runs'),queries=arg('--query-runs'),opens=arg('--reopens');
const counts={open:1,reopen:opens,reopenToRead:opens,reopenToQuery:opens,reopenToPage:opens,
  read:runs,lookup:queries,filter:queries,unchanged:runs,changed:runs,save:runs};
const fields=Object.keys(counts);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const median=ns=>{
  const s=ns.toSorted((a,b)=>a-b);
  return (s[s.length>>1]+s[(s.length-1)>>1])/2;
};
const show=n=>Number(n.toFixed(3));
const artifacts=[],visits=[];
assert.equal(lines.length,arms.length*(rounds+1),'missing or extra visits');
for(const {label,root,files,initial} of arms) {
  assert.equal(initial.length,files.length);
  const manifest=files.map((file,i)=>{
    assert.equal(digest(readFileSync(join(root,file))),initial[i],file+' changed');
    return file+'\t'+initial[i]+'\n';
  });
  const inputs_sha256=digest(manifest.join(''));
  files.forEach((file,i)=>{
    if(file.startsWith('build/')||file.endsWith('.node'))
      artifacts.push({label,artifact:file,sha256:initial[i],inputs_sha256});
  });
}
assert.match(lines[0].proof,/^[a-f0-9]{64}$/);
for(let i=0;i<rounds*arms.length;i++) {
  const round=Math.floor(i/arms.length)+1;
  const arm=(round%2?arms:arms.toReversed())[i%arms.length],s=lines[i];
  assert.deepEqual([s.type,s.round,s.label,s.backend,s.proof],
    ['sample',round,arm.label,arm.backend,lines[0].proof]);
  if(arm.policy)assert.equal(s.writeCheck,arm.policy);
  const loads=[s.load,...s.loads].map(([one])=>one);
  assert(loads.every(Number.isFinite));
  const row={label:s.label,round,position:i+1,start:s.start,readers:arm.readers??'',policy:s.writeCheck??'',
    loadMin:Math.min(...loads),loadMax:Math.max(...loads)};
  const times=s.measurements;
  assert.deepEqual(Object.keys(times).sort(),fields.toSorted());
  for(const key of fields) {
    const values=times[key];
    assert.equal(values.length,counts[key],key);
    assert(values.every(n=>Number.isFinite(n)&&n>=0));
    // Samples and their median were rounded independently by the worker.
    assert(Math.abs(median(values)-s[key])<=.00101,key+' median');
    row[key]=s[key];
  }
  row.firstSave=times.save[0];
  row.repeatedSave=runs>1?show(median(times.save.slice(1))):'';
  if(s.planner) {
    const {saveSubmit,saveHead,saveRecovery}=s.planner;
    assert.deepEqual([saveSubmit,saveHead,saveRecovery],[runs,runs,0]);
  }
  for(const k of ['saveSubmitNs','saveHeadNs','saveRecoveryNs'])row[k]=s.planner?.[k]??'';
  row.proof=s.proof;
  visits.push(row);
}

const summaries=lines.slice(visits.length);
for(const [i,{label}] of arms.entries()) {
  const batch=visits.filter(row=>row.label===label);
  assert.equal(batch.length,rounds);
  const s=summaries[i];
  assert.deepEqual([s.type,s.label],['summary',label]);
  const results={};
  for(const k of [...fields,'firstSave',...runs>1?['repeatedSave']:[]]) {
    const value=median(batch.map(r=>r[k]));
    if(k in counts)assert(Math.abs(value-s.ms[k])<.001,k+' summary');
    results[k]=show(value);
  }
  console.log(JSON.stringify({label,...results,loadMin:Math.min(...batch.map(r=>r.loadMin)),
    loadMax:Math.max(...batch.map(r=>r.loadMax)),perSaveMs:s.perSaveMs}));
}

function csv(suffix,rows) {
  const keys=Object.keys(rows[0]);
  const encode=x=>/[,"\n\r]/.test(x)?'"'+String(x).replaceAll('"','""')+'"':String(x);
  writeFileSync(prefix+'-'+suffix+'.csv',
    [keys,...rows.map(row=>keys.map(k=>row[k]))].map(row=>row.map(encode).join(',')+'\n').join(''));
}
csv('rounds',visits);
csv('digests',artifacts);
