// These inputs are independent of the package's unit tests. Compare public
// values, error phases and diagnostic codes. Wording is implementation-specific.
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual,inspect} from 'node:util';
import {createCelHost} from 'mdbase-blood/cel';
import {nativeEngine,wasmEngine} from 'mdbase-blood/node';

const binary=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const ref=await import('../'+execFileSync('scripts/spec-source',{encoding:'utf8'}).trim()+'/packages/cel-host/dist/index.js');
const cases=[['native',createCelHost(nativeEngine(binary))],['wasm',createCelHost(await wasmEngine(readFileSync(binary+'.wasm')))]];
const observed=run=>{
  try{return run();}catch(e){return {exception:e.constructor.name};}
};
const result=r=>({valid:r.valid,value:r.value,codes:r.diagnostics.map(d=>d.code)});
const source=[
  '---','type: task','title: "Open 🗺"','due: "2024-02-29"','priority: 4','score: 1.0',
  'time: "2024-10-06T01:59:59+10:00"','amount: 9007199254740993','flag: false','status:',
  'labels: [field, demo]','tags: [z, a/b, "#a", "α"]','raw: real','data: {one: 1, half: 0.5}','---',
  'Here #a/b/c #x #α and #owls.','~~~','#hidden','~~~','\x60\x60\x60','#skipped','\x60\x60\x60','',
].join('\n');
const expressions=[
  'record.type','raw.raw','type(priority) == int','type(score) == double','type(1) == type(2)',
  'type(1) == type(2.0)','type(data) == map','type(time) == google.protobuf.Timestamp',
  'type(flag) == bool','type(title) == string','type(labels) == list','type(status) == null_type',
  'priority * data.one','amount','amount - 1','[amount, priority, data]','has(raw.status)','has(raw.missing)',
  'raw.missing == null','uncaptured == null','flag || missing.n == 1','false && raw.missing == true',
  'has(record.owner) && !has(raw.owner)','raw.?owner.orValue("missing")','record.?owner.hasValue()',
  'labels.size()','labels.map(name,name.upper())','labels.filter(name,name.startsWith("d"))',
  'labels.exists(x,x=="demo")','labels.all(x,x!="")','labels.exists_one(x,x=="demo")','"demo" in labels',
  'size(title)','title.lower()','"Straße".upper()','"Hi!".matches("^[A-Z].*!$")',
  'file.inFolder("")','file.inFolder("/")','file.name','file.ext','file.basename','file.folder','file.inFolder("surveys")','file.hasTag("a")',
  'file.hasTag("#a/b")','file.body.contains("owls")','file.tags','file.links','file.embeds',
  'due.year()','due.month()','due.day()','due.dayOfWeek()','due.addYears(1)','due.addMonths(12)',
  'due.addDays(-28)','due.daysUntil("2025-03-01")','date(time)','startOfDay(due)','today()','now()',
  'time + duration("1h")','time < now()','score + 1.0','priority + 2','priority + score',
  'status == null','owner == "Alice"','data.one / 0','"2024-01-31".addMonths(1)','"bad".addDays(1)',
  'type(status) == null_type && true','priority ==','file.hasTag(','raw["not-here"]','1 + (2 * 3)',
];
const clock={now:new Date('2024-10-05T16:00:00.000Z'),timezone:'Australia/Melbourne'};
function* trace(host){
  const record=host.parseMarkdownRecord('surveys/field/A.note.md',source);
  const ctx=host.buildRecordActivation(record,{dateTimeFields:new Set(['time']),readDefaults:{owner:'Alice',status:'open'}});
  yield ['markdown',record];
  yield ['record',ctx];
  yield ['file',host.buildFileActivation(record,{includeBody:false})];
  for(const expr of expressions)yield [expr,result(host.evaluateCel(expr,ctx,clock))];
  for(const sample of ['#one #two #one',' #123 #has-dash #a_b #a/b/c','#a\\n #x.y #Z','🌊 #éclair #sea',
    '\n\x60\x60\x60text\n#hidden\n\x60\x60\x60\n#shown','#part #unterminated\x60\x60\x60 #yes','x#no\u00a0#space']){
    yield ['tags '+sample,host.extractBodyTags(sample)];
    yield ['merged tags '+sample,host.extractTags({tags:['#one','b','😀','\ue000','b',null]},sample)];
  }
  for(const [folder,need] of [['/notes/abc/','notes'],['other','o'],['x/y','x/y/'],['','/'],['a','']]){
    yield ['folder '+folder+' / '+need,host.inFolder(folder,need)];
  }
  for(const [tags,tag] of [[['#x'],'#x'],[['x'],'##x'],[['x/y'],'x'],[['x/y/z'],'x/y'],[['abc'],'a'],[['x'],'#x']])
    yield ['tag '+tags+' / '+tag,host.hasTag(tags,tag)];
  for(const [i,title] of ['Review','Alice','🚲'].entries()){
    const workflow=host.buildWorkflowActivation({event:{data:{title,done:i===0}},steps:{review:{output:{count:i}}},item:0});
    yield ['workflow '+i,host.evaluateExpressionValueTemplate({
      selected:{$expr:'event.data.done ? "done" : event.data.title'},number:{$expr:'steps.review.output.count'},
      mixed:[{$expr:'event.data.missing'},{$expr:'steps.review.output.count + 0.5'},{$expr:'event.data.title'}],
      literal:{$expr:'event.data.title',other:false},empty:{},missing:{$expr:'1 +'}
    },workflow,clock)];
  }
  const d=host.dates;
  for(const v of ['1999-12-31','2000-02-29','2001-03-01','2024-02-28','2024-02-29','2024-10-06',
    '2026-04-05','2026-11-01','2026-11-30','2038-01-19','2100-02-28']){
    yield [v+' fields',d.parseFullDate(v)];
    yield [v+' weekday',d.isoWeekday(v)];
    yield [v+' difference',d.daysUntil(v,'2026-01-01')];
    for(const n of [-13,-1,0,1,7,12]){
      for(const name of ['addDays','addMonths','addYears'])yield [v+' '+name+' '+n,d[name](v,n)];
    }
  }
  for(const tz of ['UTC','Australia/Melbourne','America/New_York','Asia/Kathmandu','Pacific/Auckland','Europe/Paris']){
    for(const v of ['2024-02-29','2024-10-06','2026-03-08','2026-04-05','2026-10-04','2026-11-01']){
      const instant=d.startOfDay(v,tz);
      yield [tz+' start '+v,instant];
      for(const offset of [-1,0,1,86399999])yield [tz+' local '+v+' '+offset,d.dateOfInstant(new Date(+instant+offset),tz)];
    }
  }
  for(const v of ['2026-02-29','2024-02-30','2024-13-01','bad',null]){
    yield ['refuse '+v,observed(()=>d.parseFullDate(v))];
  }
}
const baseline=[...trace(ref)];
for(const [kind,api] of cases){
  const actual=[...trace(api)];
  let n=0;
  for(let i=0;i<Math.max(baseline.length,actual.length);i++)if(!isDeepStrictEqual(actual[i],baseline[i])){
    if(n++<14)console.log(kind,baseline[i]?.[0],'reference',inspect(baseline[i]?.[1],{compact:true,breakLength:500}).slice(0,210),'got',inspect(actual[i]?.[1],{compact:true,breakLength:500}).slice(0,210));
  }
  console.log(kind,baseline.length-n+'/'+baseline.length,'standalone CEL observations match');
  if(n)process.exitCode=1;
}
