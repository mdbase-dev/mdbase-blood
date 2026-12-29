import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openNativeSession, wasmSessions, wasmEngine} from '../lib/node.mjs';

const binary = process.env.MDBASE_DEV ? 'build/dev' : 'build/mdbase';
const module = await WebAssembly.compile(readFileSync(binary+'.wasm'));
const cold = await wasmEngine(module);
const wasm = await wasmSessions(module);
const open = {native:files=>openNativeSession(files,{executable:binary}),wasm};
const files = {'_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8')};
for(let i=0;i<47;i++) {
  const id = (i*13)%47;
  const lines = ['---','type: task','title: Task '+id,'status: '+(id%3?'open':'done'),
    'due: 2027-01-0'+(id%8+1),'metadata: {score: '+id+'}', 'tags: [task, test]'];
  if(id%3) lines.push('priority: '+(id%5+1));
  lines.push('rank: '+['2.0','null','2','-99','"20"','0.1','true','[0]','{a: b}'][i%9]);
  files['x/'+id+'.md'] = [...lines,'---','Body '+id+' #hello'].join('\n');
}

const cases = [
  {},
  {order_by:[{field:'rank',direction:'desc'},{field:'priority'}],include_body:true},
  {types:['TASK'],where:'status == "open" && priority <= 4',order_by:[{field:'priority'},{field:'due'}],
    select:['title','raw.priority','file.name','metadata.score','types','file.tags']},
  {select:['file.path','due'],where:'priority < 2 || priority / 0 == 5',order_by:[{field:'due',direction:'desc'}]},
  {where:'status == "missing"',select:['status']},
  {where:'file.body.contains("Body")',select:['file.basename','file.body'],order_by:[{field:'file.path',direction:'desc'}]},
  {select:[{name:'score',expr:'10 / (priority - 1)'},'title'],order_by:[{field:'score'}]},
  {projections:{u:'priority * 2'},select:['projection.u','title'],order_by:[{field:'projection.u'}]},
  {order_by:[{field:'priority',direction:'desc'}],group_by:[{field:'status'}],summaries:[{field:'priority',function:'sum'}]},
];
const windows = [[0,1],[1,1],[0,0],[4,0],[0,14],[4,12],[46,2],[47,6],[90,1],[4,9223372036854775807n]];
const original = cases.map(q=>({op:'query',clock:'2026-01-01T00:00:00Z',...q}));
const unsliced = cold({op:'collection',files,operations:original}).results;
for (const [name,create] of Object.entries(open)) {
  test(name+' pages preserve full-sort order, total count, diagnostics and grouping',async t=>{
    const db = await create(files);
    t.after(()=>db.close());
    for(let i=0;i<cases.length;i++) {
      const all = unsliced[i];
      assert.ok(all.valid,JSON.stringify(all.error));
      const {results} = await db.plan(windows.map(([offset,limit])=>({...original[i],offset,limit})));
      assert.equal(results.length,windows.length);
      for (const [j,[offset,limit]] of windows.entries()) {
        const paths = all.paths.slice(offset,offset+Number(limit));
        assert.deepEqual(results[j],{
          ...all,paths,results:all.results.slice(offset,offset+Number(limit)),
          meta:{...all.meta,has_more:offset+paths.length<all.paths.length},
          body_returned:all.body_returned && !!paths.length
        }, name+' case '+i+' window '+j);
      }
    }
    assert.equal(db.version,1);
  });
}
