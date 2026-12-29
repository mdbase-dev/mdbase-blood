// Decisions are reviewed by the original Rust WASM, then redeemed independently
// on each of the three engines. Exercise changes in both content and options.
import {api,compare,request} from './helper-compare.mjs';
import {packCases} from './pack-cases.mjs';
import {nativeEngine} from '../lib/node.mjs';
import assert from 'node:assert/strict';

const {cases,digest,config,note,lock,v1,v2,standard} =
  packCases(nativeEngine(process.argv.includes('--dev')?'build/dev':'build/mdbase'));
const tests=[], manifests=new Set(), locks=new Set();
const installer={installed_by:'dev.mdbase.test'};
function inputFor({op,assets,pack,...opts},resources=config) {
  const {[pack]:manifest,...sources}=assets;
  return {manifest,sources,options:{...installer,...opts},resources};
}
function parse(source){
  if(locks.has(source))return;
  locks.add(source);
  tests.push(request('parse_lock',{source}));
}
function inspect({manifest,sources}){
  if(manifests.has(manifest))return;
  manifests.add(manifest);
  tests.push(request('load_pack',{manifest,sources}));
}
async function review(input,i){
  const {manifest,sources,resources,options}=input;
  tests.push(request('assess_type_pack',input));
  let result;
  try { result=await api.assessTypePack({pack:{manifest,sources},resources,options}); }
  catch(e){ if(e instanceof api.MdbaseError)return; throw e; }
  const expected_digest=result.assessment_digest;
  const apply=(changes={})=>tests.push(request('apply_type_pack',{...input,expected_digest,...changes}));
  apply();
  parse(result.lock_document);
  if(i%7===0) apply({expected_digest:digest('wrong ticket')});
  if(i%11===0) apply({options:{...options,installed_by:'dev.different.host'}});
  if(i%9===0) {
    const path=result.resources[0].target;
    apply({resources:{...resources,[path]:(resources[path]??'')+'a concurrent edit\n'}});
  }
}
const initial=inputFor(v1), updated=inputFor(v2);
for(const source of [undefined,null,1,{},'', 'foo: [bad', 'wrong: true',standard[lock],
   ...['kind:','version:','resources:','installed_by:','mode:','target:','digest:'].map(k=>standard[lock].replace(k,'unknown:'))])parse(source);
for(const manifest of [null,[],{},undefined,'','{}','kind: wrong','other: 2','1', 'foo: [broken',
    ...['kind:','id:','version:','resources:','mode:','target:','source:','digest:'].map(k=>initial.manifest.replace(k,'x:')),
    ...['kind','id','version','resources','mode','target','source','digest'].map(k=>initial.manifest.replace(new RegExp(k+': .*'),k+': invalid'))]){
  inspect({...initial,manifest});
}
for(const convert of [s=>s.toUpperCase(),s=>'sha256:'+s.toUpperCase(),s=>s]){
  const change=s=>s.replaceAll(/sha256:([a-f0-9]{64})/g,(_,hex)=>convert(hex));
  parse(change(standard[lock]));
  inspect({...initial,manifest:change(initial.manifest)});
  const input={...updated,manifest:change(updated.manifest)};
  inspect(input);
  await review(input,1);
}
const ticket=(await api.assessTypePack({pack:initial,resources:config,options:installer})).assessment_digest;
for(const expected_digest of [ticket.slice(7),ticket.slice(7).toUpperCase(),'sha256:'+ticket.slice(7).toUpperCase()]){
  tests.push(request('apply_type_pack',{...initial,expected_digest}));
}
for(const sources of [{},null,[],{[note]:'modified'},{[note]:null}])tests.push(request('load_pack',{...initial,sources}));
for(const options of [undefined,null,{},[],'dev.app',{},...['abc',null,false,'name.test','APP.test','dev.foo.','dev_a'].map(installed_by=>({installed_by})),
  ...[{target_overrides:{[note]:'../escape'}},{target_overrides:{[note]:'foo.md'}},{target_overrides:{missing:'_types/other.md'}},
    {target_overrides:{[note]:23}},{adopt:{missing:digest('whatever')}},{adopt:{[note]:'bad'}},
    {preserve_seed_targets:['missing']},{preserve_seed_targets:[5]},{allow_downgrade:true},
    {preserve_seed_targets:1,allow_downgrade:3,adopt:false,target_overrides:[]}
  ].map(x=>({...installer,...x}))])await review({...initial,options},1);
for(const resources of [undefined,null,[],false,{bad:15},{[lock]:'foo: broken'},{...config,[note]:'conflict'}])
  await review({...initial,resources},1);
for(const expected_digest of [null,undefined,'',42,digest('x').slice(7)])tests.push(request('apply_type_pack',{...updated,expected_digest}));
for(const [i,{files,operations:[op]}] of cases.entries()){
  const input=inputFor(op,files);
  inspect(input);
  if(files[lock])parse(files[lock]);
  await review(input,i);
}
assert.ok(tests.length>1300);
await compare('packs',tests);
