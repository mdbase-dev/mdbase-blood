// Closed membership and ordering plan, including refusal reasons. A
// supported profile can still require residual diagnostic evaluation.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {strict as assert} from 'node:assert';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const type=readFileSync('examples/tasks/_types/task.md','utf8');
const memo='---\nkind: mdbase.type\nname: Memo\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n';
const catalogs={
  plain:{},single:{'_types/task.md':type},
  both:{'_types/task.md':type,'_types/memo.md':memo},
  unicode:{'_types/memo.md':memo.replace('Memo','éclair'),'_types/task.md':type}
};
const operands=['priority','status','record.priority','raw.priority','file.path','file["path"]',
  'record["x.y"]','record[""]','created','due','record.due','unknown','file.name','nested.status','this.task',
  'record.status','projection.p','types','record','now','record.?priority','file.mtime','file'];
const literals=['null','true','false','1','1u','-1','-1.25','0.125','-1023.75','1e12','9223372036854775807',
  '9223372036854775808u','9007199254740993','""','"é"','"2026-01-01"','"2026-01-01T00:00:00Z"','"hello"','["hello"]',
  'b"hello"','timestamp("1970-01-01T00:00:00Z")'];
const calls=[
  'true','false','status','!status','status != "done"','priority in [1, 2.5, -5, 6u, false, null]','status in []',
  'has(file.mtime)','!has(file.mtime)','has(record.title)','has(file.path)','file.path == null','file.path != true',
  'file.path > 12','record.status == "a"','!(record.status == "a")','!(status != "a")',
  '!(!(priority == 1) || status == "a")','!(priority < 4)','raw.status == "done"','today() > due','active == false',
  'status in ["done","open"] || priority > 3','priority == 2 && true','record["x.y"] in [1,2]',
  'status in [a, 1]','record.status in [1,null]','3 > priority','!(!has(file.mtime))','file.hasLink("[[A]]")',
  '1+2 == 3','true || 1/0 > 0','3 == 3','"ok" == "ok"','null == null'
];
for(const text of ['a','hi','aaa','low','LOW','σσο','Αθήνα','helloσ','helloς','test\\u0000abc','abc�','👋😊😍','東京語']){
  for(const left of ['file.body.lower()','file.body','file.name.lower()','file["body"].lower()'])calls.push(left+'.contains("'+text+'")');
}
const cases=[{}];
for(const expr of calls)cases.push({where:expr});
let seq=97;
function pick(pool){seq=(Math.imul(1664525,seq)+1013904223)>>>0;return pool[seq%pool.length];}
function comparison(){
  const operand=pick(operands),literal=pick(literals),op=pick(['<','<=','>','>=','==','!=']);
  return (seq&2)?literal+' '+op+' '+operand:operand+' '+op+' '+literal;
}
for(const field of ['status','due','record.due','record.status','file.path','record["x.y"]','unknown','priority']){
  for(const literal of ['null','"x"','-1.5','true','1u']){
    for(const op of ['<','<=','>','>=','==','!='])cases.push({where:field+' '+op+' '+literal});
  }
}
for(let i=0;i<800;i++){
  const a=comparison(),b=pick(calls),c=comparison();
  const where=[a,'!('+a+')','('+a+' && '+b+') || '+c,'('+b+') && ('+a+')','('+c+') || ('+b+')',b][i%6];
  let options={};
  if(i%3===0)options.types=pick([['task'],['task','MEMO'],['TASK','task'],['unknown'],['mEMo','Task','other'],['K'],[]]);
  if(i%5<2)options.order_by=[{field:pick(['file.path','priority','file.mtime','due','types','file.name','nested.key','raw.status']),direction:i%2?'desc':'asc'},{field:'title'}];
  cases.push({where,...options});
}
for(const field of ['file.path','file.mtime','status','score','title','file.name','types','raw','file','z.foo','raw.title','projection.label']){
  for(const where of [undefined,'true','title == "x"','priority >= 4','"work" in tags']){
    cases.push({order_by:[{field}],where,select:[{name:'score',expr:'priority*2'},'title'],projections:{label:'status'}});
  }
}
for(const length of [0,1,32,62,63,64,65,71]){
  cases.push({types:Array(length).fill('TASK')});
  cases.push({where:'priority in ['+Array(length).fill('1').join(',')+']'});
  cases.push({order_by:Array(length).fill({field:'title'})});
}
let checked=0,eligible=0,exact=0;
const reasons={},diffs=[];
for(const [label,files] of Object.entries(catalogs)){
  for(let start=0;start<cases.length;start+=48){
    const operations=cases.slice(start,start+48).map(op=>({...op,op:'query_profile'}));
    const req={op:'collection',files,operations};
    const rust=rustBatch([req])[0].results;
    const a=native(req).results,b=wasm(req).results;
    assert.deepEqual(a,b);
    assert.equal(rust.length,operations.length);
    for(const [i,want] of rust.entries()){
      const got=a[i].valid?a[i]:{valid:false,location:a[i].error.location};
      if(!isDeepStrictEqual(want,got))diffs.push({label,op:operations[i],want,got});
      checked++;
      if(want.supported){
        eligible++;
        if(want.diagnostics_exact)exact++;
      }else{
        const reason=want.reason??'invalid_query';
        reasons[reason]=(reasons[reason]??0)+1;
      }
    }
  }
}
console.log(checked,'profiles,',eligible,'eligible,',exact,'with exact diagnostics, refusals',reasons);
if(diffs.length){
  writeFileSync('build/profile-diffs.json',stringify(diffs));
  console.error('Differences',diffs.length,stringify(diffs[0]));
  throw Error('physical profile mismatch');
}
