// Migrate the source examples, then run Connect on the exact target files.
// Connect is the oracle for the resulting 0.3 reads, validations and writes.
// The legacy migration and recovery checks have independent expectations.
import assert from 'node:assert/strict';
import {cpSync,readFileSync,writeFileSync,rmSync,mkdtempSync,mkdirSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {instant,seed,comparable,withRevisions,rustBatch} from './rust-collection.mjs';
import {migrationPlan,nativeEngine,wasmEngine,openDirectory,nextFiles} from '../lib/node.mjs';
const dev=process.argv.includes('--dev');
const binary=dev?'build/dev':'build/mdbase';
const native=nativeEngine(binary),wasm=await wasmEngine(readFileSync(binary+'.wasm'));
const dir='.reference/runtime/conformance/spec/examples/v0.3';
const examples=[];
const clock={instant};
const read=path=>readFileSync(path,'utf8');
function verifyTargets(targets){
  const requests=targets.map(({files,operations})=>({op:'collection',files,operations}));
  const rust=rustBatch(requests);
  const results=native.batch(requests);
  assert.deepEqual(results,wasm.batch(requests));
  let n=0;
  for(const [i,{name,operations}] of targets.entries()){
    const rows=rust[i].results;
    assert.equal(rows.length,operations.length);
    for(const [j,action] of operations.entries()){
      const row=rows[j];
      const got=results[i].results[j];
      const label=name+' '+action.op+' '+action.path;
      if(action.op==='validate'){
        assert.equal(operations[j-1].op,'read');
        Object.assign(row,{...rows[j-1],...row});
      }
      assert.deepEqual(comparable(got,action.op),comparable(withRevisions(row),action.op),label);
      assert.equal(got.valid,true,label);
      assert.equal(got.diagnostics.some(x=>x.code==='unknown_type'),false,label);
      if(action.op==='create'){
        assert.deepEqual(results[i].changes,{[action.path]:row.document});
        if(action.frontmatter.title==='Kept')assert.equal(row.frontmatter['external-id'],'keep');
      }
      n++;
    }
  }
  return n;
}

function compare(files,options={}){
  const review=migrationPlan(native,files,options);
  assert.deepEqual(migrationPlan(wasm,files,options),review);
  assert.equal(review.valid,true,JSON.stringify(review.report??review.error).slice(0,580));
  const apply={...options,mode:'apply',review};
  const plan=migrationPlan(wasm,files,apply);
  assert.deepEqual(migrationPlan(native,files,apply),plan);
  assert.equal(plan.valid,true);
  const upgraded=nextFiles(files,plan);
  const undo={mode:'restore',review};
  const restore=migrationPlan(native,upgraded,undo);
  assert.deepEqual(migrationPlan(wasm,upgraded,undo),restore);
  assert.equal(restore.valid,true,JSON.stringify(restore.error));
  const restored={...nextFiles(upgraded,restore)};
  const backup=review.confirmation.backup_path;
  assert.equal(typeof restored[backup],'string');
  delete restored[backup];
  assert.deepEqual(restored,{...files});
  return {review,upgraded,backup,plan};
}

const get=path=>[{op:'read',path},{op:'validate',path}];
// serde_json sorts the oracle request keys. Supply both hosts identical
// insertion order so a byte comparison also covers the Markdown writer.
const create=(path,frontmatter)=>({op:'create',path,type:frontmatter.type,
  frontmatter:Object.fromEntries(Object.keys(frontmatter).sort().map(k=>[k,frontmatter[k]])),clock,seed});
for(const name of ['tasknotes','pickle']){
  const spec=join(dir,name+'-migration');
  const task=name==='tasknotes';
  const contract=join(spec,'v0.3/_contracts/tasknotes.task.md');
  const options=task?{task_contract:read(contract)}:{};
  const records=task?{
    'TaskNotes/Tasks/Learn.md':'---\ntype: task\ntitle: Learn\nstatus: open\ndateCreated: 2026-01-01T00:00:00Z\n---\nPractice\n',
    'TaskNotes/Tasks/Document.md':'---\ntype: task\ntitle: Document\nstatus: done\ndateCreated: 2026-02-01T00:00:00Z\n---\n'
  }:{
    'request.md':'---\ntype: pickle_request\ntitle: Approve the proof\nresponse_type: pickle_response_approval\n---\n',
    'approve.md':'---\ntype: pickle_response_approval\nrequest: "[[request]]"\ndecision: approve\n---\n',
    'ack.md':'---\ntype: pickle_response_ack\nrequest: "[[request]]"\n---\n'
  };
  const area=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','spec-migration-'));
  try{
    const root=join(area,'collection');
    cpSync(join(spec,'current-v0.2'),root,{recursive:true});
    for(const [path,text] of Object.entries(records)){
      mkdirSync(dirname(join(root,path)),{recursive:true});
      writeFileSync(join(root,path),text);
    }
    const files=openDirectory(native,root).files;
    const {review,upgraded,backup,plan}=compare(files,options);
    assert.equal(review.report.records_checked,Object.keys(records).length);
    assert.equal(review.report.types.length,task?1:3);
    assert.equal(review.report.unsupported.length,0);
    if(task){
      assert.equal(plan.changes['_contracts/tasknotes.task.md'],options.task_contract);
      assert.equal(migrationPlan(wasm,files).error.code,'invalid_data_contract');
    }
    const approval=join(area,'approval.json');
    writeFileSync(approval,JSON.stringify(review));
    function run(args){
      const proc=spawnSync(binary,['-C',root,...args],{encoding:'utf8',timeout:60000,maxBuffer:8*1024*1024});
      if(proc.error)throw proc.error;
      assert.equal(proc.status,0,proc.stderr+proc.stdout.slice(0,450));
      return JSON.parse(proc.stdout);
    }
    const flags=task?['--task-contract',contract]:[];
    assert.deepEqual(run(['migrate',...flags]),review);
    for(const disk of [true,false]){
      if(disk)assert.equal(run(['migrate',...flags,'--review',approval,'--apply']).report.post_apply_validation,'passed');
      else assert.deepEqual(openDirectory(wasm,root).migration({...options,mode:'apply',review:run(['migrate',...flags])}).apply().length,
        Object.keys(plan.changes).length-1);
      assert.deepEqual(openDirectory(wasm,root).files,upgraded);
      if(disk)openDirectory(wasm,root).migration({mode:'restore',review}).apply();
      else assert.equal(run(['restore-migration','--review',approval,'--apply']).report.post_apply_validation,'restored');
      for(const [key,data] of Object.entries(files))assert.equal(read(join(root,key)),data);
      assert.ok(existsSync(join(root,backup)));
      assert.equal(existsSync(join(root,'_contracts/tasknotes.task.md')),false);
    }
    examples.push({name,files:upgraded,operations:[
      ...Object.keys(records).flatMap(get),
      task?create('TaskNotes/Tasks/Sample.md',{type:'task',title:'Sample',status:'open'}):
        create('more.md',{type:'pickle_request',title:'Second',response_type:'pickle_response_ack'})
    ]});
  }finally{rmSync(area,{recursive:true,force:true});}
}
console.log('TaskNotes and Pickle migrated with five records, exact contract, fresh and retained manifests.');
let checks=verifyTargets(examples);
console.log('Connect agrees on all '+checks+' reads, validations and generated writes for both examples.');

if(process.argv.includes('--legacy')){
  const directory=spawnSync('scripts/spec-source',['--legacy'],{encoding:'utf8'});
  assert.equal(directory.status,0,directory.stderr);
  const files=openDirectory(wasm,directory.stdout.trim()).files;
  const {review,upgraded}=compare(files);
  assert.equal(review.report.source_version,'0.2.0');
  assert.equal(review.report.records_checked,20);
  assert.equal(review.report.types.length,3);
  assert.equal(review.report.types.filter(x=>x.inherited_from?.[0]==='base-section').length,2);
  const records=Object.keys(files).filter(k=>/^(?:\d{2}-|appendix-)/.test(k));
  assert.equal(records.length,20);
  for(const path of records)assert.equal(upgraded[path],files[path]);
  const ops=records.flatMap(get);
  const total=verifyTargets([{name:'spec v0.2.1',files:upgraded,operations:ops}]);
  checks+=total;
  const data=wasm({op:'collection',files:upgraded,operations:ops});
  const links=data.results.filter((_,i)=>i%2).filter(x=>Object.keys(x.resolved_links).length);
  assert.equal(links.length,17);
  for(const result of data.results)assert.deepEqual(result.types,[result.path.startsWith('appendix')?'appendix':'chapter']);
  console.log('The v0.2.1 standard itself round-trips. Connect agrees on '+total+' operations over all 20 original records.');
}

// Exercise field replacement, strictness, inherited defaults, lifecycle
// checks and nested private metadata, independent of the reference examples.
const synthetic=[];
for(let i=0;i<128;i++){
  const folder=i&1?'Definitions':'_types';
  const kind=i&2?'integer':'string';
  const ext=i&4?'mdx':'md';
  const generates=i&8?'ulid':'uuid';
  const preserved=!!(i&16),strict=!!(i&32);
  const line=i&64?'\r\n':'\n',bom=i%3?'':'\uFEFF';
  const legacy=(s,bomMark='')=>bomMark+s.replaceAll('\n',line);
  const part=folder+'/item.md',path='Record.'+ext;
  const files={
    'mdbase.yaml':legacy('spec_version: "0.2.1"\nsettings:\n  types_folder: '+folder+
      '\n  default_validation: error\n  extensions: [.mdx]\n  default_strict: '+!strict+
      '\n  exclude: [archive, "*.partial.md"]\n  editor: {v: '+i+'}\n',bom),
    [part]:legacy('---\nname: item\nextends: Fields\nx-widget: '+i+
      '\nfields:\n  value: {type: '+kind+'}\n  tags: {type: list, items: string, unique: true}\n'+
      '  refs: {type: list, items: {type: object, fields: {label: {type: string, widget: {id: '+i+'}}}}}\n---\n'+
      '# Local notes — '+i+'\n',bom),
    [folder+'/fields.md']:legacy('---\nname: fields\nextends: root\n---\n'),
    [folder+'/root.md']:legacy('---\nname: root\nstrict: '+strict+
      '\nfields:\n  title: {type: string, required: true}\n  value: {type: boolean, required: true}\n'+
      '  status: {type: enum, values: [cold, warm], default: cold}\n'+
      '  external-id: {type: string, generated: '+generates+', unique: true}\n---\n'),
    [path]:legacy('---\ntype: item\ntitle: Original\nvalue: '+(kind==='integer'?i:'sample')+
      '\ntags: [one, two]\n---\nOriginal body.\n'),
    'archive/test.md':'---\ntype: item\n---\n',
    'pending/record.partial.md':'---\ntype: item\n---\n'
  };
  const {review,upgraded}=compare(files);
  assert.equal(review.report.records_checked,1);
  assert.equal(review.report.warnings.some(x=>x.code==='config_bom_removed'),!!bom);
  assert.deepEqual(review.report.types.find(r=>r.source===part).inherited_from,['fields','root']);
  const result=wasm({op:'parse',path:part,source:upgraded[part]});
  const fields=result.frontmatter;
  assert.equal(result.body,legacy('# Local notes — '+i+'\n'));
  assert.equal(fields['x-legacy-v0.2'].fields.refs.items.fields.label.widget.id,i);
  assert.equal(fields.schema.value.additionalProperties,!strict);
  assert.equal(fields.schema.value.properties.tags.uniqueItems,true);
  assert.deepEqual(fields.schema.value.required,['title']);
  assert.deepEqual(fields.schema.value.properties.value.type,[kind,'null']);
  assert.equal(fields.schema.value.properties.title.type,'string');
  assert.equal(fields.schema.value.properties.tags.items.type,'string');
  assert.deepEqual(fields.schema.value.properties.status.enum,['cold','warm',null]);
  assert.deepEqual(fields.collection.unique,[{field:'external-id'}]);
  assert.equal(fields.collection.read_defaults.status,'cold');
  assert.equal(upgraded[path],files[path]);
  const invalid=migrationPlan(wasm,{...files,[path]:files[path].replace('one, two','one, one')});
  assert.equal(invalid.valid,false);
  assert.equal(invalid.report.incompatible_records[0].path,path);
  assert.deepEqual(invalid.changes,{});
  const input={type:'item',title:preserved?'Kept':'Generated'};
  if(preserved)input['external-id']='keep';
  synthetic.push({name:'synthetic '+i,files:upgraded,operations:[...get(path),create('New.'+ext,input)]});
}
for(let i=0;i<synthetic.length;i+=16)checks+=verifyTargets(synthetic.slice(i,i+16));
console.log('128 inherited collections migrated and restored, 128 invalid variants blocked. '+checks+' Connect operations agree in total.');
