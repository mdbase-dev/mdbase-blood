// Cross every page boundary between engines. The oracle always evaluates
// the original, unpaged query once, with no cursor or expected output.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {openNativeSession,wasmSessions,stringify} from '../lib/node.mjs';
import {rustBatch,comparable,instant} from './rust-collection.mjs';
import {snapshot,path} from './bench-data.mjs';

const executable=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const wasm=await wasmSessions(readFileSync(executable+'.wasm'));
const files=snapshot(0,false);
files['mdbase.yaml']='spec_version: "0.3.0"\nsettings:\n  timezone: Australia/Melbourne\n';
files['_types/task.md']=files['_types/task.md'].replace('format: date-time}','format: local-date-time}');
const values=['null','false','true','0.5','-1.5','-1','0','1','1.0','1.25','3','-1.125','2147483648',
  '9007199254740992','9007199254740993','9223372036854775807','-9223372036854775808','"0"','"😀"','"ß"','"東京"',
  '""','"a\\u0000b"','"a"','"a/"','"Ω"','"Ж"','[]','[1,2]','[3,4]','[null]','{}','{a: 1}','{x: 1, y: 2}'];
const dates=['2024-02-29','2024-02-30','2026-10-04','2026-01-01','1900-02-01','2000-03-27','bad'];
const local=['2026-04-05T02:30','2026-10-04T02:30','2026-10-04T03:30','2026-10-04T11:00:00.00001','2026-11-01T00:30','not-a-time'];
const offsets=['2026-10-04T03:30:00+11:00','2026-10-03T16:30:00Z','2026-10-03T16:30:00.000000001Z',
  '2026-10-03T15:30:00Z','1969-12-31T23:59:59.1Z','bad'];
const size=58;
function note(i,step){
  const x=i+step;
  return [
    '---','type: task','title: Title '+(x%8),'status: '+(x%3?'open':'done'),
    'due: '+dates[x%dates.length],'created: '+local[x%local.length],'modified: '+offsets[x%offsets.length],
    ...x%7===0?[]:['priority: '+(x%4+1)],
    ...x%17===5?[]:['mixed: '+values[x%values.length]],
    'meta: {v: '+values[(3*x)%values.length]+'}','tags: [tag, v'+x%3+']','---',
    'Row '+x+' [[Tasks/000008]]\n'
  ].join('\n');
}
for(let i=0;i<size;i++)files[path(i)]=note(i,0);
const native=await openNativeSession(files,{executable}),browser=await wasm(files);
const dbs=[native,browser];
const terms=['mixed','meta.v','priority','due','created','modified','file.path','file.name','file.mtime',
  'title','tags','types','nonexistent','raw.priority','raw.mixed','score','projection.tv'];
const filters=[undefined,'status == "open"','mixed == null || status == "done"','priority > 1 && priority < 5',
  'file.hasLink("[[Tasks/000008]]")','title == "Title 3" || title == "Title 4"',
  'file.path.contains("0") && due <= today()','record.foo == 5 || priority == 3',
  'status == "unknown"','title == this.title','tags.size() > 1'];
const requests=[];
for(let i=0;i<306;i++){
  const order=terms[i%terms.length];
  const second=terms[(i*13+2)%terms.length];
  const where=filters[i%filters.length];
  const order_by=[{field:order,direction:i%2?'asc':'desc'},{field:second,direction:i%4<2?'asc':'desc'}];
  const query={op:'query',clock:instant,order_by,where,select:['file.path','priority','title','mixed'],include_body:i%14===3};
  if([order,second].includes('projection.tv'))query.projections={tv:'title.lower()'};
  if([order,second].includes('score'))query.select.push({name:'score',expr:'priority * 2'});
  if(where?.includes('this.'))query.context={this:{path:path(8)}};
  if(i%13===2){query.group_by=[{field:'status'}];query.summaries=[{function:'sum',field:'priority'}];}
  if(i%17===11)query.types=['tASK'];
  requests.push(query);
}
let pages=0,rows=0,reused=0,steps=0,stale=0,checked=0;
const diffs=[];
function comparablePage(row){
  const value=comparable(row,'query');
  value.diagnostics?.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return value;
}
try{
  let old;
  for(let start=0;start<requests.length;start+=18){
    const ops=requests.slice(start,start+18);
    const delta={[path((steps*7)%size)]:note((steps*7)%size,steps+1)};
    Object.assign(files,delta);
    assert.deepEqual(await native.sync(delta),await browser.sync(delta));
    if(old){
      for(const db of dbs){
        const bad=await db.plan(old);
        assert.equal(bad.results[0].error.code,'stale_cursor');
        stale++;
      }
    }
    const [{results}]=rustBatch([{op:'collection',files,operations:ops}]);
    for(const [index,q] of ops.entries()){
      const want=comparablePage(results[index]);
      const {op,...query}=q;
      const got={valid:true,results:[],paths:[]};
      let after,i=0;
      do{
        const db=dbs[pages%2];
        const page=await db.page({...query,limit:1+((pages*13)%16),'x-blood-page':true},after);
        const stats=page.meta['x-blood-page'];
        if(stats.mode==='reuse'){
          assert.equal(stats.evaluated,0);
          reused++;
        }
        delete page.meta['x-blood-page'];
        const {next_cursor,...meta}=page.meta;
        assert.equal(meta.has_more,next_cursor!==null);
        got.results.push(...page.results);got.paths.push(...page.paths);
        if(i===0){
          got.meta={...meta,has_more:false};
          got.diagnostics=page.diagnostics;
          got.body_returned=page.body_returned;
        }else{
          assert.deepEqual(got.diagnostics,page.diagnostics);
          assert.deepEqual(got.meta,{...meta,has_more:false});
        }
        after=next_cursor;
        if(after)old={...query,op:'query_page',after};
        pages++;rows+=page.paths.length;
        assert.ok(++i<=size+1);
      }while(after);
      const actual=comparablePage(got);
      if(!isDeepStrictEqual(want,actual)){
        const at=want.results?.findIndex((x,k)=>!isDeepStrictEqual(x,actual.results[k]));
        diffs.push({step:steps,query,at,expected:want.results?.[at],actual:actual.results[at],want,got:actual});
      }
      checked++;
    }
    steps++;
  }
}finally{await native.close();await browser.close();}
console.log(checked,'queries,',pages,'alternating pages,',rows,'rows,',reused,'warm pages,',stale,'stale cursor refusals,',diffs.length,'differences');
if(diffs.length){
  writeFileSync('build/page-differences.json',stringify(diffs));
  throw Error('keyset pagination differs from the authoritative query');
}
