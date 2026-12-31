// Verify a complete four-host SDK measurement and reproduce its table.
// Input may be the raw scripts/sdk-tests log or the JSONL stored with the report.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';

const {positionals,values}=parseArgs({allowPositionals:true,options:{
  build:{type:'string'},save:{type:'string'}
}});
assert.equal(positionals.length,1,'Pass the SDK log and optionally --build build --save path.jsonl');
const rows=readFileSync(positionals[0],'utf8').split(/\r?\n/).filter(l=>l.startsWith('{')).map(l=>JSON.parse(l));
const h=rows[0],end=rows.at(-1),samples=rows.slice(1,-1);
assert.equal(h.type,'settings');
assert(!h.profile,'Use the ordinary four-host run');
const {rounds,writes}=h;
assert(Number.isInteger(rounds)&&rounds>=4&&rounds<=40&&rounds%4===0);
assert(Number.isInteger(writes)&&writes>=3&&writes<=31&&writes%2===1);
assert.equal(end.type,'verified');
assert.equal(end.opens,4*(rounds+2));
assert.equal(end.saves,4*(rounds+1)*writes);
assert.equal(samples.length,4*(rounds+1));
const sha=/^[0-9a-f]{64}$/;
const rev=/^sha256:[0-9a-f]{64}$/;
const comparable=end.comparableRevisions;
assert.deepEqual(Object.keys(comparable).sort(),['Guard A','Guard B']);
for(const hash of Object.values(comparable))assert.match(hash,rev);
assert.notEqual(comparable['Guard A'],comparable['Guard B']);
if(h.commits){
  assert(h.syncs&&['folder','events','wal'].includes(h.commits));
  assert.equal(h.events,h.commits!=='folder');
}
const alternative=h.commits?'previous':h.events?'events':'workers';
const fourth=h.commits?'sqlite':h.syncs?'wal':'hybrid';
const hosts=['blood','rust',alternative,fourth];
const binaries={blood:'mdbase-data',rust:'reference-stdio',[alternative]:h.commits?'journal-control':'mdbase-data',
  [fourth]:h.syncs?'mdbase-data':'hybrid-stdio',engine:'libmdbase.'+(process.platform==='darwin'?'dylib':'so')};
for(const [name,file] of Object.entries(binaries)){
  assert.match(h.sha256[name],sha);
  if(values.build)assert.equal(h.sha256[name],createHash('sha256').update(
    readFileSync(join(values.build,file))).digest('hex'),name+' artifact changed');
}
if(h.commits)assert.notEqual(h.sha256.blood,h.sha256.previous);
else assert.equal(h.sha256.blood,h.sha256[alternative]);
const median=xs=>{
  const sorted=xs.toSorted((a,b)=>a-b);
  return (sorted[(xs.length-1)>>1]+sorted[xs.length>>1])/2;
};
const metric=['open','throughPage','page','save','firstSave','repeatedSave'];
for(const [i,s] of samples.entries()){
  const r=Math.floor(i/4);
  const host=hosts[r===0?i:(r-1+[0,1,3,2][i%4])%4];
  assert.equal(s.type,'sample');
  assert.equal(s.round,r);
  assert.equal(s.name,host);
  assert.equal(s.saves.length,writes);
  if(h.syncs&&r){
    assert.equal(s.syncs.length,writes);
    for(const events of s.syncs){
      assert(events.length>0);
      for(const [file,op,ns] of events){
        assert.match(file,/^[a-z-]+$/);
        assert(['data','full'].includes(op));
        assert(Number.isSafeInteger(ns)&&ns>=0);
      }
    }
  }
  assert.equal(s.pages.length,5);
  assert.equal(s.save,median(s.saves));
  assert.equal(s.firstSave,s.saves[0]);
  assert.equal(s.repeatedSave,median(s.saves.slice(1)));
  assert.equal(s.page,median(s.pages));
  assert.match(s.revision,rev);
  assert(s.throughPage>=s.open);
  for(const n of [...metric.map(key=>s[key]),s.load,...s.saves,...s.pages])assert(Number.isFinite(n)&&n>=0);
}
const timed=samples.filter(s=>s.round);
const loads=timed.map(s=>s.load);
console.log('Rounds',rounds,'load',Math.min(...loads),Math.max(...loads),'saves',end.saves,'opens',end.opens);
const entries=name=>timed.filter(s=>s.name===name);
console.log('Host',...metric);
for(const name of hosts)console.log(name,...metric.map(k=>median(entries(name).map(s=>s[k])).toFixed(2)));
if(h.syncs){
  assert.equal(h.sha256[fourth],h.sha256.blood);
  console.log('Host edits minCalls medianCalls maxCalls medianEdit medianSync totalSyncOverWallPct');
  for(const name of hosts){
    const edits=entries(name).flatMap(s=>s.saves);
    const calls=entries(name).flatMap(s=>s.syncs);
    const time=calls.map(a=>a.reduce((n,item)=>n+item[2],0)/1e6);
    const counts=calls.map(a=>a.length);
    const sum=a=>a.reduce((a,b)=>a+b,0);
    console.log(name,edits.length,Math.min(...counts),median(counts),Math.max(...counts),
      median(edits).toFixed(2),median(time).toFixed(2),(100*sum(time)/sum(edits)).toFixed(2));
  }
}
for(const [left,right] of [[fourth,'blood'],[alternative,'blood'],[alternative,'rust'],[fourth,'rust'],[fourth,alternative]]){
  const a=entries(left),b=entries(right);
  console.log(left,'faster than',right,...metric.map(k=>a.filter((s,i)=>s[k]<b[i][k]).length));
}
if(values.save)writeFileSync(values.save,rows.map(s=>JSON.stringify(s)+'\n').join(''));
