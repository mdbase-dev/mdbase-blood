import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Collection,nativeEngine,wasmEngine} from 'mdbase-blood/node';
import {createCelHost,DateValueError,normalizeCelValue} from 'mdbase-blood/cel';

const file=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const source=[
  '---','type: task','n: 3','d: 3.0','nested: {values: [1, 1.0, 9007199254740993]}',
  'file: title','due: "2026-10-04T00:30:00+10:00"','empty:','---','Body #a/b #a/b #6',''
].join('\r\n');
for(const [backend,engine] of [['native',nativeEngine(file)],['wasm',await wasmEngine(readFileSync(file+'.wasm'))]]){
  const api=createCelHost(engine);
  const record=api.parseMarkdownRecord('Inbox/A.md',source);
  const ctx=api.buildRecordActivation(record,{readDefaults:{status:'open',empty:'other'},dateTimeFields:['due']});
  const evaluate=(expr,context=ctx)=>api.evaluateCel(expr,context);
  const answer=(expr,context)=>{
    const r=evaluate(expr,context);
    assert.deepEqual(r.diagnostics,[],expr+' '+JSON.stringify(r));
    return r.value;
  };
  test(backend+' CEL host preserves integer, double, null, timestamp and wide values',()=>{
    assert.equal(record.frontmatter.n,3n);
    assert.equal(record.frontmatter.d,3);
    assert.deepEqual(ctx.nested.values,[1n,1,9007199254740993n]);
    assert.equal(ctx.due.toISOString(),'2026-10-03T14:30:00.000Z');
    assert.equal(ctx.raw.empty,null);
    assert.equal(answer('empty == null && !has(raw.status) && record.status == "open"'),true);
    assert.equal(answer('type(d) == double && type(n) == int && type(due) == google.protobuf.Timestamp'),true);
    assert.deepEqual(answer('nested.values'),[1,1,'9007199254740993']);
    assert.equal(answer('nested.values[2] + 1'),'9007199254740994');
    assert.equal(answer('file.path == "Inbox/A.md" && record.file == "title"'),true);
    assert.equal(answer('record.type == "task"'),true);
    assert.equal(evaluate('type(n) == "int"').diagnostics[0].code,'expression_evaluation_error');
    assert.equal(answer('tags == null && true'),true);
    assert.throws(()=>api.parseMarkdownRecord('bad.md','---\n- wrong\n---\n'),SyntaxError);
    assert.throws(()=>evaluate('amount',{amount:1n<<63n}),TypeError);
  });
  test(backend+' separate folder semantics for cel-host and collection queries',()=>{
    assert.equal(api.inFolder('Inbox','/'),false);
    assert.equal(answer('file.inFolder("")'),false);
    assert.equal(answer('file.inFolder("Inbox/")'),true);
    assert.deepEqual(ctx.file.tags,['6','a/b']);
    assert.equal(answer('file.hasTag("#a")'),true);
    const noBody=api.buildFileActivation(record,{includeBody:false});
    assert.equal(Object.hasOwn(noBody,'body'),false);
    assert.deepEqual(noBody.tags,ctx.file.tags);
    const db=new Collection(engine,{[record.path]:source});
    assert.deepEqual(db.query({where:'file.inFolder("") && type == "task"'}).paths,[record.path]);
  });
  test(backend+' CEL template expressions share a clock, retain literals and isolate failed siblings',()=>{
    let trips=0;
    const counted=createCelHost(request=>{trips++;return engine(request);});
    const event={data:{nested:['X'],source:'A'}};
    const workflow=api.buildWorkflowActivation({event,steps:{prior:{status:'done'}},item:0});
    const result=counted.evaluateExpressionValueTemplate([
      {$expr:'event.data.nested[0]'},{$expr:'raw.does_not_exist'},{$expr:'steps.prior.status'},
      {$expr:'1 + '},{$expr:'now()'},{$expr:'today()'},{$expr:'now()'},{$expr:'literal',extra:0},
      {$expr:'item'},{$expr:'type(item) == double'}
    ],workflow,{now:new Date('2026-11-02T17:00:00Z'),timezone:'Australia/Melbourne'});
    assert.equal(trips,1);
    assert.deepEqual(result,['X',null,'done',null,'2026-11-02T17:00:00Z','2026-11-03',
      '2026-11-02T17:00:00Z',{$expr:'literal',extra:0},0,true]);
    assert.deepEqual(evaluate('1 +').diagnostics.map(x=>x.code),['expression_compile_error']);
    assert.equal(evaluate('raw.missing').valid,true);
    assert.equal(evaluate('raw.missing').diagnostics[0].code,'expression_evaluation_error');
  });
  test(backend+' CEL host maps stay data, even when keys resemble metadata',()=>{
    const raw=JSON.parse('{"__proto__":"own","type":"date","value":["date","literal"],"constructor":true}');
    const activation=api.buildRecordActivation({path:'A.',frontmatter:raw,body:''});
    assert.equal(answer('raw["__proto__"]',activation),'own');
    assert.deepEqual(answer('raw.value',activation),['date','literal']);
    assert.equal(activation.file.basename,'A.');
    assert.equal(Object.getPrototypeOf(activation),Object.prototype);
    assert.equal(Object.hasOwn(activation,'__proto__'),true);
    assert.deepEqual(api.evaluateTemplate(raw,{},()=>null),raw);
    const mapped=normalizeCelValue(new Map([['n',1234567890123456789n],['__proto__',42n]]));
    assert.equal(mapped.n,'1234567890123456789');
    assert.equal(mapped.__proto__,42);
  });
  test(backend+' calendar helpers run at local midnight with immutable dates',()=>{
    const dates=api.dates;
    const before=dates.startOfDay('2026-10-04','Australia/Melbourne');
    const after=dates.startOfDay('2026-10-05','Australia/Melbourne');
    assert.equal(after-before,23*3600000);
    assert.equal(dates.dateOfInstant(after,'Australia/Melbourne'),'2026-10-05');
    assert.equal(dates.addMonths('2024-01-31',1),'2024-02-29');
    assert.equal(dates.daysUntil('2024-02-28','2024-03-01'),2);
    assert.equal(dates.isoWeekday('2026-10-04'),7);
    assert.equal(dates.addYears('2024-02-29',1),'2025-02-28');
    assert.throws(()=>dates.addDays('2026-02-29',1),DateValueError);
  });
}
