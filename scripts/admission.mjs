// Compare the immutable resource model for new record writes. No blob or
// host limit is applied by replay, even when replaying historical writes.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';
const dev=process.argv.includes('--dev');
const native=nativeEngine(dev?'build/dev':'build/mdbase');
const wasm=await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
let queue=[],size=0;
const totals={sources:0,accepted:0,limits:{},footprints:0};
const failures=[],groups={};
function flush(){
  if(!queue.length) return;
  const operations=queue.map(x=>x.op);
  const expected=rustBatch([{operations}])[0].results;
  const got=native.batch(operations);
  assert.deepEqual(wasm.batch(operations),got);
  for(const [i,{label,op,exact}] of queue.entries()){
    const r=expected[i],b=got[i];
    totals.sources++;
    if(r.valid) {
      totals.accepted++;
      if(exact) totals.footprints++;
    }else{
      const kind=r.error.details.limit;
      totals.limits[kind]=(totals.limits[kind]??0)+1;
    }
    // For syntactically broken files a diagnostic is allowed to stop the
    // parser at different offsets. Admission must agree on the verdict.
    if((!exact && r.valid && b.valid)||same(r,b))continue;
    groups[label]=(groups[label]??0)+1;
    failures.push({label,bytes:Buffer.byteLength(op.document),sample:op.document.slice(0,85),r,b});
  }
  queue=[];size=0;
}
function check(label,document,path='demo.base',policy='synced',exact=true){
  queue.push({label,op:{op:'write_admission',path,document,policy},exact});
  size+=document.length;
  if(size>=1100000||queue.length>=110) flush();
}
const wrap=(s,eol='\n')=>'---'+eol+s.replaceAll('\n',eol)+eol+'---'+eol+'body\n';
const scalars=['','abc','a b c','tag😀','false','TRUE','null','-2.50','1.0e+08','0x0a','2026-01-02','! 0',
  '!!str 5',"'010'","'foo''bar'",'""','"🙂\\n\\u2460"','|-\n  12345678\n  xyz','>\n  hi\n  xyz',
  'this\n  that\n  more','[3, 4, 5, 6, 7]','{x: 1, y: [ok, false]}','[one: a, two: b]','[{a: 1}, []]'];
for(const [i,v] of scalars.entries()){
  for(const key of ['a','date','"quoted"','abc xyz','29','mañana']){
    const doc=key+': '+v+'\n';
    check('scalar '+i,doc);
    check('Markdown '+i,'\uFEFF'+wrap(doc,'\r\n'),'10.md');
    if(v!=='')check('nested '+i,'key:\n  '+doc.trimEnd().replaceAll('\n','\n  ')+'\n');
  }
}
for(let i=0;i<120;i++){
  const value=i%3===0?'[1, 0, true, null]':i%3===1?'😀abc':'{"a": 2, "b": [1, ok]}';
  check('alias','title: &n '+value+'\nx: ['+Array(i).fill('*n').join(', ')+']');
  check('map','data: {'+Array.from({length:i},(_,k)=>'entry_'+k+': '+value).join(', ')+'}');
  check('seq',Array.from({length:i},(_,k)=>'- index: '+k+'\n  field: '+value).join('\n'));
}
for(const v of ['','---\n','\uFEFF','a: 1\na: 2\n','a: [','x: [aba: ','x: *missing','---\na: b\n---\nc: d','%invalid','invalid: \r x']){
  check('irregular',v,'x.base','local',false);
  check('irregular',v,'notes/test.md','synced',false);
}
for(const delta of [-4,-1,0,1,4]){
  const n=1048576+delta;
  const text='😀'.repeat(Math.floor(n/4))+'a'.repeat(n%4);
  check('size',text,'a.md');
  check('size',text,'a.md','local');
  const bytes=65536+delta;
  const x='😀'.repeat(Math.floor(bytes/4))+'z'.repeat(bytes%4);
  check('plain',wrap('key: '+x),'a.md');
  check('quoted','k: "'+x+'"');
  check('flow-key','{'+x+': false}');
  check('block-key',x+': hi');
  check('escaped','title: "'+'\\u00e9'.repeat(Math.floor(bytes/2))+'a'.repeat(bytes%2)+'"');
  check('folded','value: >-\n  '+x+'\n');
  check('anchor','foo: &'+x+' true');
  check('list','list: ['+Array(bytes-2).fill('1').join(',')+']');
  check('nulls','list: ['+Array(bytes-2).fill('~').join(',')+']');
}
for(let d=27;d<=38;d++){
  const flow='['.repeat(d)+'true'+']'.repeat(d);
  check('depth',flow);
  check('depth','key: '+flow);
  check('depth','a: &a '+flow+'\nb: [[*a]]');
  check('depth',Array.from({length:d},(_,i)=>'  '.repeat(i)+'key:').join('\n')+' value\n');
  check('depth','- '.repeat(d)+'0');
}
for(const n of [3000,4000,5000,6500,7500,7800,8000,8100,8192,8193,8300,9000,10000,12500,16384,18000]){
  check('map heap',Array.from({length:n},(_,i)=>'k'+i+': x\n').join(''));
  check('alias heap','x: &x {b: [1, 2, 3]}\ny: ['+Array(n).fill('*x').join(', ')+']');
}
for(const size of [12,31,63,64,101,127,200]){
  const prefix='x: &x ['+Array(size).fill('1').join(', ')+']\ny: [';
  for(const count of [Math.floor(65536/(size+1))-2,Math.floor(65536/(size+1))-1,Math.floor(65536/(size+1)),Math.floor(65536/(size+1))+1])
    check('expanded values',prefix+Array(count).fill('*x').join(', ')+']');
}
flush();
console.log('Record write admission vs Connect',JSON.stringify(totals));
if(failures.length){
  writeFileSync('build/admission-diffs.json',JSON.stringify(failures,null,2));
  console.error(failures.length,'differences',groups);
  process.exitCode=1;
}
