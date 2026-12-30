// Compare both package interfaces on the actual rc20 -> rc23 inputs.
// Ask the Rust module for each digest and pass it unchanged to Blood.
import {api,compare,request} from './helper-compare.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const file=name=>readFileSync('.reference/runtime/crates/core/tests/tasknotes_upgrade/'+name,'utf8');
const hash=s=>createHash('sha256').update(s).digest('hex');
const app='dev.tasknotes.app',task='_types/task.md',schema='_schemas/tasknotes/tasknotes-task.schema.json';
const simple={'mdbase.yaml':'spec_version: "0.3.0"\n'};
const digest=s=>'sha256:'+hash(s);
const backup=(path,s)=>'_types/setup-backups/'+hash(s)+'/'+path.split('/').at(-1)+'.bak';
const cases=[];
let writes=0,backups=0;
function pack(version){
  const {manifest,resources}=JSON.parse(file(version+'.json'));
  return {manifest:JSON.stringify(manifest),sources:Object.fromEntries(resources.map(r=>[r.source,r.document]))};
}
function apply(files,ops){
  const next={...files};
  for(const op of ops){
    const {path}=op;
    assert.equal(op.baseRevision,Object.hasOwn(next,path)?digest(next[path]):undefined);
    if(op.kind==='resource_put'){
      assert.equal(op.mustNotExist,!Object.hasOwn(next,path));
      if(path.endsWith('.bak')){
        assert.ok(Object.entries(files).some(([target,body])=>backup(target,body)===path&&op.doc===body));
        backups++;
      }
      next[path]=op.doc;
    }else{
      assert.equal(op.kind,'resource_delete');
      delete next[path];
    }
    writes++;
  }
  return next;
}
async function test(files,provision,setup,opts={}){
  const options={installed_by:app,...opts};
  const declaration={application_id:app,declaration_digest:digest(app),requirements:{configuration:[]},
    provisions:{configuration:[],type_packs:[{provision,options}]}};
  const input=setup?{resources:Object.entries(files).map(([path,source])=>({path,source})),setup:declaration}:
    {...provision,options,resources:files};
  const name=setup?'collection_resources':'type_pack';
  const args=setup?input:{resources:files,options,pack:provision};
  cases.push(request('assess_'+name,input));
  let assessed;
  try{assessed=setup?await api.assessCollectionResources(args):await api.assessTypePack(args)}
  catch(e){if(e instanceof api.MdbaseError)return;throw e}
  const expected_digest=assessed.assessment_digest;
  cases.push(request('apply_'+name,{...input,expected_digest}));
  if(!assessed.applicable)return;
  const change={...args,expectedDigest:expected_digest};
  try{
    const result=setup?await api.applyCollectionResources(change):await api.applyTypePack(change);
    return apply(files,result.ops);
  }catch(e){if(!(e instanceof api.MdbaseError))throw e}
}

const old=pack('rc20'),next=pack('rc23'),plugin=file('task.md');
const stock=await test(simple,old,false);
assert.ok(stock?.[task]);
const imported={'mdbase.yaml':file('mdbase.yaml'),[task]:plugin};
for(const [path,doc] of Object.entries(stock)){
  if(path.startsWith('_schemas/tasknotes/')||path==='_contracts/tasknotes.task/0.3.0-rc.6.md')imported[path]=doc;
}
const variants=[simple,stock,imported,{...stock,...imported},{...imported,[task]:file('legacy-rc3.md')},
  {...imported,[backup(task,plugin)]:plugin},{...imported,[backup(task,plugin)]:'newer\n'},
  {...stock,[backup(schema,stock[schema])]:'occupied\n'},{...imported,[schema]:'{"type":"number"}'},
  {...imported,[task]:plugin.replaceAll('date_due','my_deadline').replaceAll('legacy-11','custom')},
  {...imported,[task]:plugin+'my personal edit\n'},{...stock,[task]:stock[task]+'local body\n'}];
for(const setup of [false,true]){
  for(const files of variants)await test(files,next,setup);
  await test(stock,next,setup,{target_overrides:{[task]:'_types/Inbox.md'}});
  await test(imported,next,setup,{preserve_seed_targets:[task]});
}
assert.ok(writes>0);
if(process.env.MDBASE_HELPERS_CURRENT==='1')assert.ok(backups>0);
console.log('Guarded TaskNotes resource operations',{writes,backups});
await compare('tasknotes',cases);
