import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine,migrationPlan,nextFiles} from '../lib/node.mjs';
import {instant,seed} from '../scripts/rust-collection.mjs';

const binary=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const engines={native:nativeEngine(binary),wasm:await wasmEngine(readFileSync(binary+'.wasm'))};
const v1=JSON.parse(readFileSync('fixtures/migration-v1.json'));
const config='mdbase.yaml',type='_types/note.md';
const old={'mdbase.yaml':'spec_version: "0.2.0"\nsettings: {default_validation: error}\n',
  [type]:[
    '---','name: note','match: {path_glob: "*.md"}','fields:',
    '  id: {type: string, generated: {random: 8}}',
    '  title: {type: string, required: true}',
    '  owner: {type: link}',
    '  status: {type: enum, values: [open, closed], default: open}',
    '  label: {type: string, min_length: 2}',
    '  due: {type: date}',
    '  children: {type: list, items: {type: object, fields: {name: {type: string, required: true}, note: {type: string}}}}',
    '---','Keep this description.',''
  ].join('\n'),
  'n.md':'---\ntype: note\ntitle: A\nid: a1b2c3d4\nowner: null\nstatus: ~\nlabel: null\ndue: null\nchildren: [{name: N, note: null}]\n---\nBody.\n'
};
for(const [backend,engine] of Object.entries(engines)){
  test(backend+' can restore a version 1 backup after the optional field change',()=>{
    const restore=migrationPlan(engine,nextFiles(v1.source,{valid:true,changes:v1.changes}),{mode:'restore',review:v1.review});
    assert.ok(restore.valid,JSON.stringify(restore.error));
    assert.deepEqual(restore.changes,v1.source);
  });
  test(backend+' explicit null survives migration without relaxing required properties or list items',()=>{
    const source={...old,[type]:old[type].replace('{random: 8}','uuid')};
    const review=migrationPlan(engine,source);
    assert.ok(review.valid,JSON.stringify(review.report));
    assert.equal(review.report.incompatible_records.length,0);
    const files=nextFiles(source,migrationPlan(engine,source,{mode:'apply',review}));
    const [record]=engine({op:'collection',files,operations:[{op:'read',path:'n.md'}]}).results;
    assert.equal(record.effective_frontmatter.status,null);
    assert.equal(record.frontmatter.owner,null);
    assert.equal(record.document,old['n.md']);
    for(const [k,v] of [['title: A','title: ~'],['label: null','label: X'],['name: N','name: null'],['[{name: N, note: null}]','[null]'],['status: ~','status: other']]){
      const bad=migrationPlan(engine,{...source,'n.md':source['n.md'].replace(k,v)});
      assert.equal(bad.valid,false,k);
      assert.equal(bad.report.incompatible_records[0].path,'n.md');
    }
  });
  test(backend+' random ID changes are explicit, review-bound, guarded and reversible',()=>{
    const blocked=migrationPlan(engine,old);
    assert.equal(blocked.valid,false);
    assert.deepEqual(blocked.changes,{});
    assert.equal(blocked.report.unsupported[0].field,'id');
    for(const replace_random of ['uuid','ulid']){
      const review=migrationPlan(engine,old,{replace_random});
      assert.equal(review.valid,true,JSON.stringify(review.error));
      assert.deepEqual(review.report.warnings.find(w=>w.code==='random_generator_replaced'),
        {path:type,field:'id',code:'random_generator_replaced',length:8,replacement:replace_random});
      for(const changed of [undefined,replace_random==='uuid'?'ulid':'uuid']){
        const result=migrationPlan(engine,old,{mode:'apply',review,replace_random:changed});
        assert.equal(result.valid,false);
        assert.deepEqual(result.changes,{});
      }
      const plan=migrationPlan(engine,old,{mode:'apply',review,replace_random});
      const files=nextFiles(old,plan);
      const backup=JSON.parse(files[review.confirmation.backup_path]);
      assert.equal(backup.version,2);
      assert.equal(backup.replace_random,replace_random);
      assert.equal(files['n.md'],old['n.md']);
      for(const id of [undefined,'chosen',null]){
        const op={op:'create',path:'new.md',frontmatter:{type:'note',title:'Added',id},clock:instant,seed};
        const row=engine({op:'collection',files,operations:[op]}).results[0];
        assert.equal(row.valid,true,JSON.stringify(row.error));
        const actual=row.frontmatter.id;
        if(id!==undefined)assert.equal(actual,id);
        else assert.match(actual,replace_random==='uuid'?/^[a-f0-9-]{36}$/:/^[0-9A-Z]{26}$/);
      }
      const restored=migrationPlan(engine,files,{mode:'restore',review});
      assert.equal(restored.valid,true);
      assert.deepEqual(restored.changes,{[config]:old[config],[type]:old[type]});
    }
    for(const invalid of ['{random: 0}','{random: "8"}','{random: 65}','{random: 8, x: 1}']){
      const source={...old,[type]:old[type].replace('{random: 8}',invalid)};
      assert.equal(migrationPlan(engine,source,{replace_random:'uuid'}).valid,false);
    }
    const constrained={...old,[type]:old[type].replace('generated:', 'max_length: 8, generated:')};
    assert.equal(migrationPlan(engine,constrained,{replace_random:'uuid'}).valid,false);
    assert.throws(()=>migrationPlan(engine,old,{replace_random:'sequence'}),/replace_random/);
  });
}
