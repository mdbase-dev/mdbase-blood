// Live cross-implementation comparisons. No saved answers. The Rust
// conformance adapter starts each operation from the supplied immutable cut.
import assert from 'node:assert/strict';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {instant,seed,rustBatch,withRevisions} from './rust-collection.mjs';
import {nativeEngine,loadEngine,stringify} from '../lib/node.mjs';

const {values} = parseArgs({options:{
  dev:{type:'boolean'}, cases:{type:'string',default:'32'}, filter:{type:'string',default:'.'}
}});
const filter = new RegExp(values.filter);
const count = Number(values.cases);
assert.ok(Number.isSafeInteger(count) && count>0 && count<=512);
const engines = values.dev ? [nativeEngine('build/dev')] : [nativeEngine(), await loadEngine('wasm')];
const task = readFileSync('examples/tasks/_types/task.md','utf8');
const config = 'spec_version: "0.3.0"\nsettings:\n  timezone: UTC\n  validation: error\n  exclude: [ignored/**]\n';
let state = 0xdbcafe;
function random(n) {
  state = (Math.imul(1664525,state)+1013904223)>>>0;
  return Math.floor(state*n/2**32);
}
function sorted(x) {
  // serde_json::Map sorts keys with its default features. Give both
  // producers the same iteration order, including newly inserted fields.
  if (Array.isArray(x)) return x.map(sorted);
  if (x && typeof x==='object') return Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])]));
  return x;
}

function* inputs(sample) {
  const files = {'mdbase.yaml':config,'_types/task.md':task,'ignored/no.md':'---\ntype: task\n---\n','note.md':'A [[Tasks/0|reference]]\n'};
  const n = 4+random(18);
  const names = ['Zéro','A bookmark','三','Morgen','🚃','☔️','A flower','ß','á','α','Ω'];
  for(let i=0;i<n;i++) {
    const title = names[random(names.length)] + ' '+i;
    const eol = (i+sample)%7 ? '\n' : '\r\n';
    const lines = ['---','type: task','title: '+title,'status: '+(random(4)?'open':'done')];
    if (random(3)) lines.push('priority: '+(1+random(5)));
    if (random(3)) lines.push('due: 2026-02-'+String(1+random(28)).padStart(2,'0'));
    lines.push('tags: [task, '+(i%2?'house':'work')+']', 'cost: '+(random(20)-10)/2,
      'details: {index: '+i+'}', '---', 'Résumé '+i, i?'Related [[0]]':'# Header','');
    files['Tasks/'+i+'.md'] = lines.join(eol);
  }
  const path = 'Tasks/'+random(n)+'.md';
  const other = 'Tasks/0.md';
  const dir = () => random(2)?'asc':'desc';
  const query = (name,args) => [name,{op:'query',clock:instant,types:['task'],...args}];
  const op = (name,operation) => [name,{clock:instant,seed,...operation}];
  const group_by = [{field:'status',direction:dir()}];
  const order_by = [{field:'priority',direction:dir()},{field:'due',direction:dir()}];
  const window = {offset:random(7),limit:random(9)};
  const patch = {priority:1+random(5), status:random(2)?'done':'open'};
  const frontmatter = {type:'task', title:'Added '+sample, status:'open', tags:['task','two words']};
  const requests = [
    query('paths',{}),
    query('all',{types:[],select:['file.path','title','file.name','priority'],include_body:true}),
    query('typed',{select:['title','priority','due','tags','details.index'],order_by,...window}),
    query('case',{types:['TASK'],where:'priority <= 3 && status == "open"',order_by}),
    query('tags',{where:'tags.exists(t,t == "work")',select:['file.folder','cost']}),
    query('body',{where:'file.body.contains("Résumé")',select:['file.path'],include_body:true,...window}),
    query('order',{order_by:[{field:'title',direction:dir()}],select:['title']}),
    query('projection',{projections:{rank:'priority * 2',score:'projection.rank - 1'},where:'projection.score > 3',
      select:['projection.score','title',{name:'high',expr:'priority <= 2'}],order_by:[{field:'projection.rank',direction:dir()}]}),
    query('context',{context:{this:{path}},where:'priority <= this.priority',select:['title']}),
    query('raw',{select:['title','raw.priority','file.ext'],order_by:[{field:'raw.priority',direction:dir()}],...window}),
    query('computed',{select:[{name:'length',expr:'title.size()'},{name:'weekday',expr:'priority * 2'}],
      order_by:[{field:'length',direction:dir()}]}),
    query('count',{group_by,summaries:[{field:'priority',function:'count'}],order_by,...window}),
    query('reduce',{group_by,summaries:['sum','minimum','maximum','average'].map(fn=>({field:'cost',function:fn})),...window}),
    query('group',{group_by:[{field:'priority',direction:dir()},...group_by],...window}),
    query('empty',{where:'false',summaries:[{field:'title',function:'count'}]}),
    query('unknown',{types:['unknown']}),
    query('bad-member',{extra:1}),
    query('bad-zone',{timezone:'Invalid/Missing'}),
    query('bad-cycle',{projections:{x:'projection.z',z:'projection.x'}}),
    query('bad-offset',{offset:-1}),
    ['read',{op:'read',path}],
    ['missing',{op:'read',path:'not-here.md'}],
    ['validate',{op:'validate',path}],
    ['type',{op:'get_type',name:'task'}],
    op('create',{op:'create',path:'Tasks/Added.md',frontmatter,body:'Added by test\n'}),
    op('update',{op:'update',path,patch}),
    op('body-replace',{op:'update',path,body:'A replacement 🪶\n'}),
    op('list',{op:'update',path,add:{tags:['new','task']},remove:{tags:['work']}}),
    op('unset',{op:'update',path,unset:['due','cost']}),
    op('rename',{op:'rename',from:other,to:'Tasks/New title.md',update_refs:true}),
    op('delete',{op:'delete',path:other}),
    op('batch',{op:'batch',operations:[{kind:'create',input:{frontmatter,path:'Tasks/Added.md'}},{kind:'update',input:{path,patch}}]}),
    op('invalid-record',{op:'update',path,patch:{priority:6}}),
    op('conflict',{op:'update',path,if_revision:'sha256:'+seed,patch}),
    op('duplicate',{op:'create',path,frontmatter}),
    op('bad-config',{op:'update',path,patch}),
  ];
  for (const [name,row] of requests) {
    if (!filter.test(name)) continue;
    const source = name==='bad-config' ? {...files,'mdbase.yaml':'spec_version: "0.3"\n'} : files;
    yield {sample,name,request:{op:'collection',files:sorted(source),operations:[sorted(row)]}};
  }
}

// Compare the adapter's actual data, ignoring human-readable diagnostic
// wording. Inspect operation-specific metadata added by the Blood host.
function comparable(input, op) {
  const value = structuredClone(input);
  if (value.error) {
    delete value.error.message;
    if (value.error.details && Object.keys(value.error.details).length===0) delete value.error.details;
  }
  for (const key of ['diagnostics','issues']) {
    for (const issue of value[key]??[]) delete issue.message;
  }
  if (value.frontmatter_changed) {
    assert.ok(['update','create','rename'].includes(op));
    assert.ok(Array.isArray(value.frontmatter_changed));
    delete value.frontmatter_changed;
  }
  if (op==='delete' && value.deleted===true) { delete value.deleted; delete value.path; }

  return value;
}

let checked=0;
const failures = new Map();
for (let sample=0;sample<count;sample++) {
  const entries = [...inputs(sample)];
  if (!entries.length) continue;
  const requests = entries.map(x=>x.request);
  const oracle = rustBatch(requests.map(req=>{
    const [row]=req.operations;
    const operations = [row];
    if (row.op==='validate') operations.push({op:'read',path:row.path});
    if (row.op==='update'||row.op==='rename') operations.push({op:'read',path:row.from??row.path});
    // The batch consists of independent operations on disjoint data, with
    // no random generation. Also run each through the Rust write adapter.
    if (row.op==='batch') for (const {kind,input} of row.operations)
      operations.push({op:kind,...input});
    return {...req,operations};
  }));
  const actual = engines[0].batch(requests);
  for (const other of engines.slice(1)) assert.deepEqual(other.batch(requests),actual);
  assert.equal(oracle.length,actual.length);
  for (let i=0;i<actual.length;i++) {
    checked++;
    const {name,request} = entries[i];
    const {op} = request.operations[0];
    const [reference,...extra] = oracle[i].results;
    const [blood] = actual[i].results;
    if (op==='validate') Object.assign(reference,{...extra[0],...reference});
    if (op==='batch' && reference.valid) {
      reference.operations = extra.map((item,index)=>({
        ...withRevisions(item),index,kind:request.operations[0].operations[index].kind,
      }));
      assert.equal(blood.operations?.length,extra.length);
      for (let j=0;j<extra.length;j++) {
        assert.equal(actual[i].changes[extra[j].path],extra[j].document);
        assert.ok(Array.isArray(blood.operations[j].frontmatter_changed));
        delete blood.operations[j].frontmatter_changed;
      }
    }
    if (reference.valid && ['update','create','rename'].includes(op)) {
      const prior = extra[0]?.frontmatter??{};
      const next = reference.frontmatter;
      const delta = [...new Set([...Object.keys(prior),...Object.keys(next)])]
        .filter(k=>!isDeepStrictEqual(prior[k],next[k])).sort();
      assert.deepEqual(blood.frontmatter_changed?.toSorted(),delta,name);
      if (reference.document!==extra[0]?.document || op==='rename')
        assert.equal(actual[i].changes[reference.path],reference.document);
    }
    if (op==='delete' && reference.valid) {
      assert.equal(blood.path,request.operations[0].path);
      assert.equal(actual[i].changes[blood.path],null);
    }
    const want = comparable(withRevisions(reference),op);
    const got = comparable(blood,op);
    if (!isDeepStrictEqual(want,got)) {
      const first=failures.get(name)??{sample,name,request,want,got,count:0};
      first.count++;
      failures.set(name,first);
    }
    if (!got.valid && !got.preflight) assert.deepEqual(actual[i].changes,{});
  }
}
assert.ok(checked>0,'No comparisons selected');
const report = [...failures.values()];
writeFileSync('build/collection-diffs.json',stringify(report,2));
const failed = report.reduce((n,d)=>n+d.count,0);
console.log((values.dev?'dev':'native + WASM')+' vs Rust '+(checked-failed)+'/'+checked+' collection operations');
for (const {name,count,sample,got,want} of report) {
  const keys = [...new Set([...Object.keys(want),...Object.keys(got)])].filter(k=>!isDeepStrictEqual(want[k],got[k]));
  console.log(name,count,'first',sample,keys.join(', '),want.error?.code??'',got.error?.code??'');
}
if (failed) process.exitCode = 1;
