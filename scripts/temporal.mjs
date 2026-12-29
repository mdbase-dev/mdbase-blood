// Run independent reads, CEL evaluation, sorting, validation and creates at
// the same immutable snapshot in the Rust adapters and both Blood engines.
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {writeFileSync} from 'node:fs';
import {nativeEngine,loadEngine,stringify} from '../lib/node.mjs';
import {instant,seed,rustBatch,withRevisions,comparable} from './rust-collection.mjs';

const engines = process.argv.includes('--dev') ? [nativeEngine('build/dev')] : [nativeEngine(),await loadEngine()];
const times = [
  '2026-03-08T02:30:12.5012345679','2026-11-01T01:30',
  '2026-10-04T02:15:30','2026-04-05T01:40','2011-12-30T10:05',
  '2026-11-01T06:00:00Z','2026-11-01T00:40:15-05:00',
];
const offset = {type:'string',format:'date-time'}, local = {type:'string',format:'local-date-time'};
const either = {anyOf:[offset,local]};
const wrapped = {oneOf:[{$ref:'#/$defs/instant'},{$ref:'#/$defs/wall'}]};
const mixed = {anyOf:[local,offset,{type:'string',format:'date'}]};
const zones = ['', 'UTC','America/New_York','Australia/Melbourne','Australia/Lord_Howe','Pacific/Apia','Asia/Kathmandu'];
const configurations = [{at:either},{at:wrapped},{at:mixed},{at:local},{at:offset},
  {at:{$ref:'#/$defs/time'}},{at:{type:'string'}}, {at:either,both:true}];

function type(name, props) {
  const schema = {type:'object',properties:props,$defs:{instant:offset,wall:local,time:either}};
  return ['---','kind: mdbase.type','name: '+name,'version: 1','match: { path_glob: "events/**/*.md" }',
    'schema:','  dialect: json-schema-2020-12','  value: '+JSON.stringify(schema),'---',''].join('\n');
}

const failures = new Map();
let comparisons = 0;
for(const {at,both} of configurations) {
  const entries = [];
  for(const timezone of zones) {
    const config = 'spec_version: "0.3.0"\nsettings:\n  validation: error\n'+(timezone?'  timezone: '+timezone+'\n':'');
    const files = {'mdbase.yaml':config,'_types/event.md':type('event',{at, entries:{type:'array',items:wrapped}, section:{type:'object',properties:{at}}})};
    if(both) files['_types/other.md']=type('other',{at:local});
    const operations = [];
    for (const [i,t] of times.entries()) {
      const path='events/'+i+'.md';
      files[path]=['---','at: "'+t+'"','entries: ["'+t+'"]','section: {at: "'+t+'"}','---',''].join('\n');
      operations.push({op:'read',path});
      for (const expression of ['at','raw.at','entries[0]','section.at','at == raw.at']) {
        operations.push({op:'evaluate_cel',clock:instant,path,expression});
      }
    }
    operations.push({op:'query',clock:instant,where:'at == timestamp("2026-11-01T05:30:00Z")'});
    for (const field of ['at','raw.at','section.at']) {
      operations.push({op:'query',clock:instant,order_by:[{field}],select:[field]});
    }
    operations.push({op:'create',path:'events/new.md',frontmatter:{at:times[0]},clock:instant,seed});
    entries.push({op:'collection',files,operations});
  }
  const rust = rustBatch(entries);
  const blood = engines[0].batch(entries);
  for (const extra of engines.slice(1)) assert.deepEqual(extra.batch(entries),blood);
  for (const [i,request] of entries.entries()) {
    assert.equal(rust[i].results.length,request.operations.length);
    assert.equal(blood[i].results.length,request.operations.length);
    for(const [j,op] of request.operations.entries()) {
      const want = comparable(withRevisions(rust[i].results[j]),op.op);
      const got = comparable(blood[i].results[j],op.op);
      comparisons++;
      if(!isDeepStrictEqual(got,want)) {
        const kind = op.expression ?? op.op;
        const e=failures.get(kind)??{kind,at,both,timezone:zones[i],op,got,want,n:0};
        e.n++;
        failures.set(kind,e);
      }
    }
  }
}
const report = [...failures.values()];
const failed = report.reduce((n,e)=>n+e.n,0);
writeFileSync('build/time-diffs.json',stringify(report,2)+'\n');
console.log((comparisons-failed)+'/'+comparisons+' temporal comparisons with Rust ('+engines.length+' Blood engines)');
if (failed) {
  console.error(report.map(item=>item.kind+' '+item.n).join('\n'));
  process.exitCode = 1;
}
