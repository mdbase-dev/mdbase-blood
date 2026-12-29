// Compare native, guest and Connect's materialized query metadata. Verify
// generation framing independently using Node primitives.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {openNativeSession,wasmSessions,stringify,nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';
import {snapshot,path} from './bench-data.mjs';
const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const bytes=readFileSync(binary+'.wasm');
const guest=await wasmSessions(bytes),native=nativeEngine(binary),cold=await wasmEngine(bytes);
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const byPath=(a,b)=>compare(a.path,b.path);
function generation(files,fields){
  const hash=createHash('sha256');
  const number=n=>{const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); hash.update(b)};
  const frame=s=>{number(Buffer.byteLength(s)); hash.update(s)};
  hash.update('mdbase/v1/query-index-generation\0').update(Buffer.from([2]));
  number(5);number(1);number(3);
  const resources=Object.keys(files).filter(k=>k==='mdbase.yaml'||k.startsWith('_types/')||k.endsWith('.json')).sort(compare);
  number(resources.length);
  for(const path of resources){
    frame(path);
    number(Buffer.byteLength(files[path]));
    hash.update(createHash('sha256').update(files[path]).digest());
  }
  number(fields.length);
  for(const {source,path_key} of fields){
    hash.update(Buffer.from([source]));
    frame(Buffer.from(path_key,'hex'));
  }
  return hash.digest('hex');
}
const files=snapshot(319,true);
const type='_types/task.md';
files[type]=files[type].replace('    properties:',[
  '    properties:',
  '      local: {type: string, format: local-date-time}',
  '      plain: {type: string}',
  '      who: {type: string}',
  '      dotted.name: {type: string, format: date-time}',
  '      obj: {}',
  '      生日: {}',
  '      état: {}',
  '      read: {}',
  '      data: {}',
  '      É: {}'
].join('\n')).replace('  read_defaults:',"  path: {pattern: 'Tasks/{who}.md', fields: [who]}\n  read_defaults:");
files['_types/log.md']=files[type].replaceAll('task','log')
  .replace('format: date}', 'format: time}').replaceAll('local-date-time','date-time').replace('priority: 3','priority: 2');
const mtimes={};
const n=['9223372036854775807','9007199254740993','-9007199254740993','-9223372036854775808','4e25','0.125','null','"42"','42','-1.0','3.141592653589793'];
const wide='x'.repeat(700);
for(let i=0;i<319;i++){
  const p=path(i);
  if(i%3)mtimes[p]=i%2?i-109:1698796345765+i;
  if(i%6===0)continue;
  files[p]=[
    '---', ['type: task','type: log','types: [task, log]','types: [unknown]','type: task',''][i%6],
    'title: Project '+i, i%3?'status: done':'status: null',
    i%4?'priority: '+n[i%n.length]:'',
    'points: '+n[(i*2)%n.length],
    'due: '+['2027-10-04','2000-02-29','1999-02-29','null','false'][i%5],
    'local: '+['2026-10-04T02:30:00','2026-04-05T02:30:00','2026-01-01T00:19:00.123456789','2026-03-30T17:24:00Z'][i%4],
    'created: 2026-12-12T00:36:00.123456789+05:30',
    'dotted.name: 2026-12-13T01:23:51Z',
    'É: '+i,'生日: 日','état: Très bien','obj: {x: 1, y: [1, 2]}',
    'tags: [a, b, c]','plain: '+(i%9===0?wide:'άλφα'), i%13?'':'who: alias',
    '---','ΣΟΣ ß İ α𐐌 \0 '+i,'#hash\n'
  ].join('\n');
}
files['é.md']='No fields.\n';
files['🦉.md']='---\ntype: task\n---\n';
files['0.md']='---\nx: [\n---\ninvalid\n';
files['bad.md']='---\ninvalid\n---\n';
const configs=[
  {},{preferred:['who','due','É'],max_fields:8},{preferred:[],max_fields:0},
  {fields:['points','priority','missing','obj','tags','who','local','created','modified','dotted.name','plain','É','生日','état','due','status']},
  {fields:['points','priority','missing','obj','tags','who','local','created','dotted.name','plain','É','生日','état','due','status'],max_bytes:32,body:false},
  {fields:['due','created','plain','tags','who','obj','dotted.name','É','生日','état'],max_bytes:21},
  {fields:['points','title','priority','plain','local'],max_bytes:16},
  {fields:['obj','x'],max_bytes:11},{fields:[],max_bytes:0}
];
let total=0,omissions=0,checks=0,pages=0;
const diffs=[];
function compareData(actual,expected,detail){
  checks++;
  if(!isDeepStrictEqual(actual,expected)&&diffs.length<8)diffs.push({detail,actual,expected});
}
async function run(files,mtimes,configs){
  const request={op:'collection',files,mtimes,operations:configs.map(options=>({...options,op:'index_rows'}))};
  const [oracle]=rustBatch([request]);
  const host=await openNativeSession(files,{executable:binary,mtimes});
  const wasm=await guest(files,{mtimes});
  try{
    for(const [ix,options] of configs.entries()){
      const expected=oracle.results[ix];
      const manifest=await host.indexManifest(options);
      assert.equal(manifest.version,2);assert.equal(manifest.projection_version,5);
      assert.deepEqual(manifest.sem,[1,3]);
      assert.deepEqual(await wasm.indexManifest(options),manifest);
      compareData(manifest.columns,expected.columns,{ix,part:'columns'});
      assert.equal(manifest.generation,generation(files,expected.columns));
      assert.equal(manifest.records,expected.rows.length);
      const rows=[];
      for(let offset=0;offset!==null;){
        const opts={...options,generation:manifest.generation,offset,limit:67};
        const part=await host.indexRows(opts);
        assert.deepEqual(await wasm.indexRows(opts),part);
        const {rows:batch,absent,next_offset,...meta}=part;
        assert.deepEqual(meta,manifest);
        assert.deepEqual(absent,[]);
        assert.ok(next_offset===null||next_offset>offset);
        rows.push(...batch);offset=next_offset;pages++;
      }
      rows.sort(byPath);
      assert.equal(rows.length,expected.rows.length);
      for(const [i,row] of rows.entries()){
        compareData(row,expected.rows[i],{ix,i,path:row.path});
        omissions+=row.fields.filter(v=>v.error==='too_wide').length;
        total++;
      }
      const paths=[path(5),'not here.md','é.md',path(48),path(5),'_types/task.md'];
      const test={...options,paths};
      const selected=await host.indexRows(test);
      assert.deepEqual(await wasm.indexRows(test),selected);
      const command={op:'collection',files,mtimes,operations:[{...test,op:'index_rows'}]};
      assert.deepEqual(native(command).results[0],selected);
      assert.deepEqual(cold(command).results[0],selected);
      compareData(selected.rows,paths.flatMap(path=>expected.rows.filter(r=>r.path===path)), {ix,part:'paths'});
      assert.deepEqual(selected.absent,['not here.md','_types/task.md']);
    }
    const bad=[{fields:['x','x']},{fields:['a'],preferred:[]},{fields:['title'],max_bytes:12},{max_bytes:8193},{max_fields:17},{max_fields:1},{fields:[5]},{body:0},{generation:'wrong'},{offset:-1},{limit:0},{paths:[null]}];
    for(const opts of bad){
      for(const db of [host,wasm])await assert.rejects(db.indexRows(opts));
    }
  } finally{await Promise.all([host.close(),wasm.close()]);}
}
await run(files,mtimes,configs);
const zoned={...files,'mdbase.yaml':files['mdbase.yaml'].replace('UTC','Australia/Melbourne')};
await run(Object.fromEntries(Object.entries(zoned).reverse()),mtimes,configs.slice(0,5));
if(diffs.length){
  writeFileSync('build/index-rows-diffs.json',stringify(diffs));
  throw Error('Row projection mismatches, see build/index-rows-diffs.json. First '+JSON.stringify(diffs[0].detail));
}
assert.ok(omissions>0);
console.log('Index projection | Rust = native = WASM | '+total+' rows, '+pages+' windows, '+omissions+' wide cells, '+checks+' comparisons');
