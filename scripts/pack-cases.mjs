// Share the installed receipts and seed upgrade mutations across API surfaces.
import {plan,nextFiles} from '../lib/node.mjs';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

export function packCases(native) {
  const spec='.reference/runtime/conformance/spec/';
  const digest=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
  const config={'mdbase.yaml':'spec_version: "0.3.0"\n'};
  const examples='examples/v0.3/', upgrades=examples+'seed-upgrades/';
  const name='mdbase-pack.yaml', note='_types/note.md', lock='mdbase.lock.yaml';
  const folder=dir=>{
    const inputs={};
    for(const file of readdirSync(spec+dir,{recursive:true,withFileTypes:true})) {
      if(file.isFile()) {
        const path=file.parentPath+'/'+file.name;
        inputs[path.slice(spec.length+dir.length+1)]=readFileSync(path,'utf8');
      }
    }
    return inputs;
  };
  const ask=dir=>({op:'assess_type_pack',assets:folder(dir),pack:name});
  const apply=(op,d)=>({...op,op:'apply_type_pack',assessment_digest:d});
  const load=key=>ask(upgrades+key);
  const v1=load('v1'),v2=load('v2'),v3=load('v3'),plain=load('v1.5-plain'),latest=load('v3-only-v2');
  const runtime=ask('standard-packs/mdbase-runtime/0.2.0');
  const task=ask(examples+'tasknotes-migration/v0.3');
  const cases=[];
  function test(label,files,op){
    // The Rust fixture builder does a single pass using the initial catalog.
    // Supply schemas separately so the adapter also sees indirect references.
    const resources=Object.fromEntries(Object.entries(files).filter(([k])=>k.startsWith('schemas/')));
    cases.push({label,files,resources,operations:[op]});
  }
  function install(label,files,op){
    test(label,files,op);
    const result=plan(native,files,op).results[0];
    assert.ok(result.applicable,label+': '+JSON.stringify(result.error??result.issues));
    return nextFiles(files,plan(native,files,apply(op,result.assessment_digest)));
  }
  const canvas=folder(examples+'canvas-runtime'),contract='_contracts/mdbase.record.modified/1.0.0.md';
  const approved={...runtime,adopt:{[contract]:digest(canvas[contract])}};
  test('canvas: unmanaged contract',canvas,runtime);
  test('canvas: stale adoption',canvas,{...runtime,adopt:{[contract]:digest('outdated')}});
  const installed=install('canvas: reviewed contract',canvas,approved);
  const report=plan(native,installed,{op:'validate_all'}).results[0];
  assert.equal(report.valid,true);
  assert.equal(report.types.length,11);
  assert.deepEqual(report.diagnostics,[]);
  test('canvas: repeat',installed,runtime);
  const standard=install('standard',config,runtime);
  test('standard: repeat',standard,runtime);
  test('standard: user edit',{...standard,[contract]:standard[contract]+'personal notes\n'},runtime);
  const {[contract]:removedContract,...incomplete}=standard;
  test('standard: missing contract',incomplete,runtime);
  const both=install('two packs',standard,v1);
  test('standard: other receipt',both,runtime);
  test('seeds: other receipt',both,v2);
  const tasks=install('tasknotes',config,task),taskFile='_types/task.md';
  test('tasknotes: repeat',tasks,task);
  test('tasknotes: changed type',{...tasks,[taskFile]:tasks[taskFile]+'local body\n'},task);
  test('tasknotes: override',tasks,{...task,target_overrides:{[taskFile]:'_types/renamed.md'}});
  for(const dir of readdirSync(spec+upgrades).sort()){
    if(dir.startsWith('invalid-')) test('invalid: '+dir,config,load(dir));
  }
  const variants={v1,plain,v2,v3,latest};
  const updates={
    same:s=>s,
    body:s=>s+'Personal instructions.\n',
    crlf:s=>s.replaceAll('\n','\r\n'),
    comment:s=>s.replace('kind:','# user\nkind:'),
    title:s=>s.replace('A note.','Custom notes.'),
    schema:s=>s.replace('type: string','type: string, maxLength: 40'),
    version:s=>s.replace('version: 1','version: 3').replace('version: 2','version: 4'),
    conflict:s=>s.replace('version: ','version: 2 # '),
    multiple:s=>s.replace('version: ','version: 7 # ').replace('      title:', '      flag: {type: boolean}\n      title:'),
    extra:s=>s.replace('    properties:', '    properties:\n      category: {type: string}'),
    created:s=>s.replace('    properties:', '    properties:\n      created: {type: integer}'),
    malformed:s=>'---\nname: [invalid\n---\n'+s
  };
  const inUse={'Notes/one.md':'---\ntype: note\ntitle: One\n---\n'};
  for(const [from,source] of Object.entries(variants)){
    const initial=install('init '+from,config,source);
    for(const [to,desired] of Object.entries(variants)){
      const label=from+' to '+to;
      for(const [key,edit] of Object.entries(updates)) {
        const document=edit(initial[note]);
        const files={...initial,...inUse,[note]:document};
        test(label+' '+key,files,desired);
        if (key==='same' || key==='body' || key==='multiple' || key==='extra' || key==='version') {
          const {[lock]:_,...noReceipt}=files;
          test(label+' '+key+' untracked',noReceipt,desired);
        }
      }
      const {[note]:_,...missing}=initial;
      test(label+' removed',missing,desired);
      test(label+' approved downgrade',initial,{...desired,allow_downgrade:true});
      test(label+' preserve',initial,{...desired,preserve_seed_targets:[note]});
      test(label+' moved',initial,{...desired,target_overrides:{[note]:'_types/user.md'}});
      const local=initial[note]+'edited\n';
      test(label+' adopt',{...initial,[note]:local},{...desired,adopt:{[note]:digest(local)}});
      test(label+' stale',{...initial,[note]:local},{...desired,adopt:{[note]:digest(initial[note])}});
    }
  }
  return {cases,apply,digest,config,name,note,lock,v1,v2,v3,task,runtime,standard};
}
