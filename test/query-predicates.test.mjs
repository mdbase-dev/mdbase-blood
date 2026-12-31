// Resident predicate shortcuts against a full scan of the same session.
// Nothing here depends on which shortcut the engine picks. Fast answers are
// asked for twice, so both a first use and any retained state are compared.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession, wasmSessions, wasmEngine} from '../lib/node.mjs';

const binary = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const module = await WebAssembly.compile(readFileSync(binary+'.wasm'));
const engine = await wasmEngine(module);
const open = {native:files=>openNativeSession(files,{executable:binary}), wasm:await wasmSessions(module)};
const clock = '2026-11-01T06:30:00Z';
const counters = ['x-blood-index','x-blood-candidates'];
const reports = Object.fromEntries(counters.map(name=>[name,true]));
const str = JSON.stringify;
const ops = ['<','<=','>','>=','==','!='];
const doc = (fields,body='') => '---\n'+fields.map(x=>x+'\n').join('')+'---\n'+body;

// The optional reports are the only members allowed to differ.
function plain(result) {
  if(result.meta) for(const name of counters) delete result.meta[name];
  return result;
}
async function answers(db,operations) {
  const {results} = await db.plan(operations);
  assert.equal(results.length,operations.length);
  return results;
}
// Returns the control's answers. Batches stay below the eight saved orders,
// so the second pass can observe what the first one retained.
async function check(sessions,queries,note='') {
  const output = [];
  for(let i=0;i<queries.length;i+=6) {
    const batch = queries.slice(i,i+6).map(q=>({op:'query',clock,...q}));
    let first;
    for(const [backend,db] of Object.entries(sessions)) {
      const fast = (await answers(db,batch.map(q=>({...q,...reports})))).map(plain);
      const again = (await answers(db,batch)).map(plain);
      const scans = await answers(db,batch.map(q=>({...q,...reports,'x-blood-full-scan':true})));
      for(const [j,scan] of scans.entries()) {
        const label = [backend,note,str(batch[j])].join(' ');
        if(scan.valid) assert.deepEqual(scan.meta['x-blood-candidates'],
          {mode:'scan',indexed:false,evaluated:db.catalog.records},label);
        plain(scan);
        assert.deepEqual(fast[j],scan,'first '+label);
        assert.deepEqual(again[j],scan,'repeat '+label);
        if(first) assert.deepEqual(scan,first[j],'across backends '+label);
      }
      first ??= scans;
    }
    output.push(...first);
  }
  return output;
}
async function start(t,files) {
  const sessions = {};
  for(const [backend,make] of Object.entries(open)) {
    const db = sessions[backend] = await make(files);
    t.after(()=>db.close());
  }
  return sessions;
}
async function sync(sessions,files,changes) {
  for(const db of Object.values(sessions)) assert.ok((await db.sync(changes)).valid);
  for(const [p,data] of Object.entries(changes)) {
    if(data===null) delete files[p];
    else files[p] = data;
  }
}
// Reopening catches a scan and a shortcut sharing the same stale record.
function reopened(files,queries,results) {
  const fresh = engine({op:'collection',files,operations:queries.map(q=>({op:'query',clock,...q}))}).results;
  for(const [i,result] of results.entries()) assert.deepEqual(result,fresh[i],'reopened '+str(queries[i]));
}

const settings = {
  'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: America/New_York}\n',
  '_types/event.md':doc(['kind: mdbase.type','name: event','version: 1','match: {path_glob: "events/**"}',
    'schema:','  dialect: json-schema-2020-12','  value:','    type: object','    properties:',
    '      at: {type: string, format: date-time}','      local: {type: string, format: local-date-time}',
    '      day: {type: string, format: date}',
    'collection:','  read_defaults: {title: "Mango", tags: [area/1, default], label: "é"}']),
};
// YAML spellings. Undefined leaves the key out. The last few order differently
// by UTF-16 unit and code point, or only become equal after normalization.
const titles = [undefined,'null','""','0','1.5','true','[Task 1]','{a: Task 1}','"Task 000001"','"Task 000010"',
  '"Task 000010"','"Task 2"','"task 000001"','2027-01-05','"2027-01-05T00:00:00Z"','Mango','"é"','"e\\u0301"',
  '"ß"','"ẞ"','"ΟΣ"','"Ος"','"\\uFFFD"','"\\U0001F600"','"Task 000010 "','"Task\\n1"','"Task\\u00001"'];
const tags = [undefined,'null','[]','[area/1]','[area/1, area/1]','[area/10, area/1]','area/1','[null, area/1]',
  '[1, area/1]','[area/1, 1]','{area/1: 1, b: 2}','[[area/1]]','[true, {a: area/1}]','["é"]','["e\\u0301"]',
  '[Area/1]','[""]','["ß", "日本/語"]','3','2027-01-05'];
const bodies = ['','A short note for task 000001.','a SHORT note for TASK 000001.','needle needle','need\nle','aaab',
  'aab aaaab','Café É','Cafe\u0301','ß ẞ ss','ΟΔΟΣ οδος οδοσ','日本語 😀','😁','line\r\nnext','nul \0 byte',
  '---\ntitle: needle\n---\n','#area/1 #é','x'.repeat(5000)+'needle'];
const moments = [undefined,'null','"2026-11-01T05:30:00Z"','"2026-11-01T01:30:00-04:00"','"2026-11-01T06:30:00.5Z"',
  '"not a time"','7','"2026-11-01"'];
function mixed(i,shift=0) {
  const at = (list,step=1) => list[(i*step+shift)%list.length];
  const fields = Object.entries({title:at(titles),tags:at(tags,3),label:at(titles,5),at:at(moments),
    local:['"2026-11-01T01:30"',undefined,'"2026-11-01T01:30:00"','"later"'][(i+shift)%4],
    day:['2026-11-01',undefined,'"2027-01-05"','"soon"','3'][(i+shift)%5],
    status:['open','done','null',undefined][(i+shift)%4],n:['1','2.5','"3"',undefined,'0'][(i*3+shift)%5],
  }).filter(([,x])=>x!==undefined).map(([key,x])=>key+': '+x);
  return doc(fields,at(bodies));
}
const place = i => (i%4===0?'notes/':'events/')+(i%7===0?'é':'r')+String(i).padStart(3,'0')+'.md';
// Strings and lists of strings only. Without warnings an engine may keep its
// answer, so edits to these exercise retained state.
const words = ['Task 000001','Task 000010','Task 000010','Task 2','Mango','é','ß','\uFFFD','\u{1F600}',''];
function tidy(i,shift=0) {
  const at = (list,step=1) => list[(i*step+shift)%list.length];
  return doc(['title: '+str(at(words)),'label: '+str(at(words,3)),
    'tags: '+at(['[]','[area/1]','[area/10, area/1]','["é"]','[area/1, area/1, "é"]','[Area/1]']),
    'status: '+at(['open','done']),'n: '+at([1,2,3])],at(bodies));
}
function collection(count,make=mixed) {
  const files = {...settings};
  // Reverse insertion makes inventory order visible in the warnings.
  for(let i=count-1;i>=0;i--) files[place(i)] = make(i);
  return files;
}
const view = {select:['title','tags','raw.label','file.path'],limit:7};
const search = [
  ...['','needle','Needle','short note','000001.','aab','aaab','a','É','é','e\u0301','ß','ss','Σ','ς','σ','😀','\u{1F601}',
    '日本','\n','\r\n','\0','---','title: needle','absent','needle needle needle','x'.repeat(300)+'needle']
    .map(x=>'file.body.contains('+str(x)+')'),
  '!file.body.contains("needle")','"needle".contains(file.body)','file.body.contains(title)','file.body.contains(1)',
  'title.contains("Task")','file.body.contains("need" + "le")','file.body.contains("needle") && title < "Task 2"',
  'title < "Task 2" && file.body.contains("needle")','file.body.contains("needle") || title.contains("é")',
  'file.body.contains("needle") && 1 / 0 == 1','file.body.contains("needle") || 1 / 0 == 1',
  'file.body.contains("needle") == true','file.body.contains("a") && file.body.contains("b")',
  'file.body.contains("needle") ? n > 1 : n < 1','body.contains("needle")',
];
const member = [
  ...['area/1','Area/1','area/10','default','','é','e\u0301','ß','日本/語','1','absent'].map(x=>'tags.exists(t, t == '+str(x)+')'),
  '"area/1" == "area/1" && tags.exists(t, "area/1" == t)','tags.exists(title, title == "area/1")',
  'tags.exists(tags, tags == "area/1")','tags.exists(t, title == "Mango")','tags.exists(t, t == title)',
  'raw.tags.exists(t, t == "area/1")','record.tags.exists(t, t == "area/1")','file.tags.exists(t, t == "area/1")',
  'tags.exists(t, t == 1)','tags.exists(t, t != "area/1")','tags.exists(t, t >= "area/1")',
  'tags.exists(t, t == "area/1" || t == "é")','tags.exists(t, t == "area/1" && 1 / 0 == 1)',
  'tags.exists(t, t == "area/1") || tags.exists(t, t == "é")','tags.exists(t, t == "area/1") && tags.exists(t, t == "area/10")',
  '!tags.exists(t, t == "area/1")','tags.exists_one(t, t == "area/1")','tags.all(t, t == "area/1")','"area/1" in tags',
  'tags != null && tags.exists(t, t == "area/1")','has(record.tags) && tags.exists(t, t == "area/1")',
  'status == "open" && tags.exists(t, t == "area/1")','tags.exists(t, t == "area/1") && 1 / 0 == 1',
  'missing.exists(t, t == "area/1")','title.exists(t, t == "Task 1")',
];
const constants = ['','Task 000010','Task 2','Mango','é','e\u0301','ß','\uFFFD','\u{1F600}','2027-01-05','2027-01-05T00:00:00Z'];
const compared = [
  ...constants.flatMap(x=>ops.flatMap(op=>['title '+op+' '+str(x),str(x)+' '+op+' label'])),
  ...['raw.title','record.title','file.path','file.name','file.body','tags','n','missing','title.size','day','local','at']
    .flatMap(field=>['<','>='].map(op=>field+' '+op+' "events/r010.md"')),
  ...['at','local','day','raw.at'].flatMap(field=>['"2026-11-01T05:30:00Z"','"2026-11-01T01:30"','"2026-11-01"']
    .flatMap(x=>['<=','>','=='].map(op=>field+' '+op+' '+x))),
];
const ranges = [['Task 000001','Task 2'],['Task 000010','Task 000010'],['Task 2','Task 000001'],['','Mango'],['e','ß'],
  ['Zebra','\uFFFD'],['\uFFFD','\u{1F601}'],['2026','2028']];
const spans = ranges.flatMap(([a,b])=>[
  'title >= '+str(a)+' && title < '+str(b),str(b)+' >= title && '+str(a)+' < title',
  '!(title < '+str(a)+' || title >= '+str(b)+')']).concat(
  'title > "Mango" && label < "é"','title >= "A" && title >= "Task" && title <= "Task 2"',
  'title >= "Task" && title < "Task 2" && 1 / n > 0','1 / n > 0 && title >= "Task" && title < "Task 2"',
  'title >= "Task" && title < "Task 2" && status == "open"','title >= "Task" ? title < "Task 2" : n > 1',
  '"Task" <= title < "Task 2"');
const grouping = {group_by:[{field:'status'}],summaries:[{function:'count',field:'n'},{function:'sum',field:'n'},
  {function:'minimum',field:'title'},{function:'filled',field:'title'}]};

test('body, tag and ordered string predicates agree with a scan on mixed records',async t=>{
  const files = collection(54);
  const sessions = await start(t,files);
  const orders = [undefined,[{field:'title'}],[{field:'title',direction:'desc'},{field:'file.path',direction:'desc'}],[{field:'n'}]];
  const queries = [...search,...member,...compared,...spans].map((where,i)=>({...view,where,
    ...(orders[i%4]?{order_by:orders[i%4]}:{}),offset:i%5===4?3:0,include_body:i%9===0}));
  const results = await check(sessions,queries);
  const found = Object.fromEntries(results.map((r,i)=>[queries[i].where,r]));
  // The comparisons above would also pass if every query were rejected.
  assert.equal(found['file.body.contains("")'].meta.total_count,54);
  for(const where of [search[1],member[0],'title < "Task 2"','title >= "Task 000001" && title < "Task 2"'])
    assert.ok(found[where].meta.total_count>0 && found[where].meta.total_count<54,where);
  assert.ok(results.filter(r=>r.valid && r.diagnostics.length>0).length>=20);
  assert.ok(results.filter(r=>r.valid && r.diagnostics.length===0).length>=20);
  reopened(files,queries,results);
});

test('title ranges group, summarize and warn in the order of a scan',async t=>{
  const files = collection(54);
  const sessions = await start(t,files);
  const custom = {...grouping,summary_functions:{ratio:'1 / (size(values) - 2)'},
    summaries:[{function:'ratio',field:'n'},{function:'average',field:'n',name:'mean'}]};
  const queries = spans.flatMap((where,i)=>[
    {where,limit:4,...grouping},
    {where,limit:0,summaries:grouping.summaries},
    {where,...view,group_by:[{field:'title',direction:'desc'},{field:'day'}],order_by:[{field:'n',direction:'desc'}]},
    i%2 ? {where,...custom} : {where,limit:3,projections:{score:'10 / n'},select:['projection.score'],
      group_by:[{field:'projection.score'}]},
  ]).concat(['file.body.contains("needle")','tags.exists(t, t == "area/1")'].map(where=>({where,...grouping,limit:2})),
    {types:['event'],where:spans[0],...grouping},{types:['EVENT','event'],where:spans[0],limit:3});
  const results = await check(sessions,queries);
  assert.ok(results.some(r=>r.valid && r.meta.groups?.length>2));
  assert.ok(results.some(r=>r.diagnostics.some(d=>d.details?.expression.startsWith('summaries.'))));
  assert.ok(results.some(r=>new Set(r.diagnostics.map(d=>d.path)).size>5));
  reopened(files,queries,results);
});

test('retained predicates follow content, structural and definition changes',async t=>{
  const files = collection(60,tidy);
  const sessions = await start(t,files);
  const hot = [
    {...view,where:'file.body.contains("needle")'},
    {...view,where:'tags.exists(t, t == "area/1")',order_by:[{field:'title',direction:'desc'}]},
    {...view,where:'tags != null && tags.exists(t, t == "é")'},
    {...view,where:'title >= "Task 000001" && title < "Task 2"',order_by:[{field:'title'}]},
    {...view,where:'label <= "é"'},
    {where:'title >= "M" && title < "Task 2"',limit:2,...grouping},
  ];
  const others = [...search,...member,...compared,...spans];
  let warned = 0, quiet = 0;
  const event = settings['_types/event.md'];
  for(let round=0;round<27;round++) {
    const changes = {};
    // Content edits, sometimes to a body or to frontmatter alone.
    for(let j=0;j<=round%4;j++) {
      const i = (round*11+j*5)%60;
      if(files[place(i)]===undefined) continue;
      changes[place(i)] = round%3===0 ? files[place(i)]+'needle '+round : tidy(i,round+j);
    }
    const live = Object.keys(files).filter(p=>/^(notes|events)\/[^o]/.test(p));
    if(round%3===1) changes[live[(round*7)%live.length]] = null;
    if(round%5===2) {
      // Moving in or out of the glob changes defaults with the same bytes.
      const from = live[(round*3)%live.length];
      changes[(from.startsWith('notes/')?'events/':'notes/')+'moved'+round+'.md'] = files[from];
      changes[from] = null;
    }
    if(round%7===3) changes[place(80+round)] = tidy(round,round);
    // Mixed records arrive for a while and leave again.
    if(round===9 || round===15) for(let i=0;i<4;i++) changes['events/odd'+i+'.md'] = round===9 ? mixed(i*5+1) : null;
    if(round===12) changes['_types/event.md'] = event.replace('Mango','Task 000010').replace('area/1','é');
    if(round===20) changes['_types/event.md'] = event.replace('      at:','      title: {type: string, format: date-time}\n      at:');
    if(round===25) changes['_types/event.md'] = event;
    if(round%8===5) for(const db of Object.values(sessions)) {
      const bad = {...changes,'mdbase.yaml':'spec_version: broken'};
      assert.equal((await db.sync(bad)).valid,false);
    }
    // Restoring a deleted path puts it at the end of the inventory.
    if(round===17) {
      const back = live[4];
      await sync(sessions,files,{[back]:null});
      await check(sessions,hot,'deleted '+round);
      changes[back] = tidy(1,round);
    }
    await sync(sessions,files,changes);
    // Other queries can evict the hot ones, so leave most rounds alone.
    const queries = round%4!==3 ? hot : [...hot,...Array.from({length:6},(_,j)=>({...view,where:others[(round*37+j*41)%others.length]}))];
    const results = await check(sessions,queries,'round '+round);
    warned += results.filter(r=>r.diagnostics.length>0).length;
    quiet += results.filter(r=>r.valid && r.diagnostics.length===0 && r.meta.total_count>0).length;
    if(round%6===5) reopened(files,queries,results);
  }
  assert.ok(warned>0 && quiet>90);
});

test('one late faulty record adds its warnings to warmed predicates and takes them away',async t=>{
  const files = {...settings};
  for(let i=0;i<40;i++) files['notes/'+(39-i)+'.md'] = doc(['title: Task '+i%4,'tags: [area/'+i%3+']','label: a','n: 1'],'text '+i%5);
  const sessions = await start(t,files);
  const queries = ['title >= "Task 1" && title < "Task 3"','tags.exists(t, t == "area/1")','title.contains("Task")',
    'file.body.contains("text 1") && label < "b"','label < "b"'].map(where=>({where,limit:0}));
  const clean = await check(sessions,queries);
  assert.ok(clean.every(r=>r.diagnostics.length===0 && r.meta.total_count>0));
  // Two faults at once, out of path order. Their warnings follow the inventory.
  const paths = ['notes/9.md','notes/30.md'], good = Object.fromEntries(paths.map(p=>[p,files[p]]));
  for(const fields of [['title: 4','tags: 5','label: [1]'],['title: null','tags: null','label: null'],[]]) {
    await sync(sessions,files,Object.fromEntries(paths.map(p=>[p,doc(fields,'text 1')])));
    const broken = await check(sessions,queries,str(fields));
    assert.ok(broken.some(r=>r.diagnostics.length===2));
    reopened(files,queries,broken);
    await sync(sessions,files,good);
    assert.deepEqual(await check(sessions,queries,'repaired'),clean);
  }
});

test('large uniform collections with repeated keys keep exact counts, pages and group limits',async t=>{
  const size = 1280, files = {...settings};
  const title = i => 'Task '+String(i%32).padStart(3,'0');
  const row = i => doc(['title: '+title(i),'status: '+(i%4?'open':'done'),'n: '+i%5,
    'tags: [area/'+i%8+', common, area/'+i%8+']'],'The same short note'+(i%50===0?' with a needle.':'.'));
  const name = i => 'notes/'+String(i).padStart(5,'0')+'.md';
  const all = Array.from({length:size},(_,i)=>i);
  for(const i of all) files[name(i)] = row(i);
  const sessions = await start(t,files);
  const cases = [
    ['file.body.contains("same short")',()=>true],['file.body.contains("needle")',i=>i%50===0],
    ['file.body.contains("Needle")',()=>false],['tags.exists(t, t == "common")',()=>true],
    ['tags.exists(t, t == "area/3")',i=>i%8===3],['tags.exists(t, t == "area/9")',()=>false],
    ['title >= "Task 010" && title < "Task 013"',i=>i%32>=10&&i%32<13],['title >= "Task"',()=>true],
    ['title > "Task 030"',i=>i%32===31],['"Task 001" > title',i=>i%32===0],
    ['title >= "Task 010" && title < "Task 030" && file.body.contains("needle") && tags.exists(t, t == "area/4")',
      i=>i%32>=10&&i%32<30&&i%50===0&&i%8===4],
  ];
  const windows = [{limit:25},{limit:9,offset:20,order_by:[{field:'title',direction:'desc'}]}];
  const queries = cases.flatMap(([where])=>windows.map(w=>({where,select:['title'],...w})));
  const verify = async (dropped=new Set()) => {
    const results = await check(sessions,queries);
    for(const [i,[where,match]] of cases.entries()) {
      const rows = all.filter(x=>!dropped.has(x) && match(x));
      const sorted = rows.toSorted((a,b)=>b%32-a%32||a-b);
      for(const [j,want] of [rows.slice(0,25),sorted.slice(20,29)].entries()) {
        const got = results[i*2+j];
        assert.equal(got.meta.total_count,rows.length,where);
        assert.deepEqual(got.paths,want.map(name),where);
        assert.deepEqual(got.diagnostics,[],where);
      }
    }
  };
  await verify();
  // Twenty-five titles hold exactly 1,000 rows, the grouping limit. One more is refused.
  const sum = {limit:1,group_by:[{field:'status'}],summaries:[{function:'sum',field:'n'}]};
  const below = {...sum,where:'title >= "Task 000" && title < "Task 025"'};
  const above = {...sum,where:'title >= "Task 000" && title <= "Task 025"'};
  const [fits,over] = await check(sessions,[below,above]);
  const inside = all.filter(i=>i%32<25);
  assert.equal(inside.length,1000);
  assert.equal(fits.meta.total_count,1000);
  assert.deepEqual(fits.meta.groups,['done','open'].map(status=>{
    const rows = inside.filter(i=>(i%4===0)===(status==='done'));
    return {values:{status},count:rows.length,summaries:{sum:rows.reduce((n,i)=>n+i%5,0)}};
  }));
  assert.equal(over.error?.code,'query_budget_exceeded');
  // A batch beyond the retained edit limit, then deletions alone.
  await sync(sessions,files,Object.fromEntries(all.slice(0,80).map(i=>[name(i),row(i)+' '])));
  await verify();
  const dropped = new Set(all.filter(i=>i%97===5));
  await sync(sessions,files,Object.fromEntries([...dropped].map(i=>[name(i),null])));
  await verify(dropped);
  await check(sessions,[below,above]);
});

test('projections, raw values, file metadata and diagnostics use only the required inputs',async t=>{
  const files={...settings,
    'events/source.md':doc(['n: 1','at: "2027-02-01T09:03:17+02:00"','local: "2027-02-01T12:00:00"'],'Body #urgent [[target]]'),
    'events/target.md':doc(['n: 0','title: Creek','tags: [field]'],'Second'),
    'elsewhere.md':doc(['n: 3','title: École','tags: []'],'Outside #walk')};
  const db=await start(t,files);
  const queries=[
    {select:['title','raw.n','file.path','types']},
    {select:['file.tags','file.mtime','file.ext','file.basename','file.body']},
    {where:'raw.n == 1',select:['at','raw.local',{name:'zoned',expr:'raw.at == timestamp("2027-02-01T07:03:17Z")'}]},
    {projections:{p:'n * 2',q:'projection.p - 1'},select:['title','projection.q',{name:'high',expr:'n >= 2'}],
      where:'projection.q < 4',order_by:[{field:'projection.p',direction:'desc'}]},
    {projections:{p:'file.body.contains("Body")'},select:['projection.p','file.path']},
    {projections:{p:'raw.n + 1'},select:['projection.p','file.name']},
    {projections:{p:'record.n * 2'},select:['projection.p','raw.n']},
    {where:'[1, 2].exists(x, x == raw.n)',select:['file.path']},
    {where:'1 / n == 1',select:['file.path']},
    {where:'n == 1 ? file.hasTag("urgent") : raw.n > 1',select:['title']},
    {where:'"events/target.md" in file.links || file.name == "target.md"',select:['title']},
    {context:{this:{path:'events/source.md'}},where:'this.n == 1',select:['raw.title','file.path']},
    {group_by:[{field:'file.folder'}],summaries:[{function:'sum',field:'raw.n'}]},
    {group_by:[{field:'raw.n'}],summaries:[{function:'count',field:'file.tags'}]},
    {order_by:[{field:'file.name'}],select:[{name:'expr',expr:'n'}]},
    {select:[{name:'computed',expr:'file.path'},{name:'tag',expr:'file.tags.exists(t,t == "walk")'}]},
    {select:[{name:'fold',expr:'file.body.lower()'},{name:'r',expr:'raw'},{name:'rec',expr:'record'}]},
    {projections:{bad:'1 / 0'},where:'n == 1',select:['title']},
  ];
  const results=await check(db,queries,'query inputs');
  reopened(files,queries,results);
  for(const [i,result] of results.entries())assert.ok(result.valid,str([queries[i],result.error]));
  assert.equal(results[2].results[0].values.zoned,true);
  assert.equal(results[2].results[0].values.at,'2027-02-01T09:03:17+02:00');
  assert.deepEqual(results[8].diagnostics.map(w=>w.path),['events/target.md']);
  assert.equal(results.at(-1).diagnostics.length,3);
  await sync(db,files,{'elsewhere.md':null,'events/target.md':files['events/target.md']+' #walk'});
  reopened(files,queries,await check(db,queries,'inputs after edits'));
});
