// Companion cases use the same upstream gateway and public SDK with actual
// plans. They do not replace or change the upstream tests in gate.mjs.
import {afterEach,expect,it,vi} from 'vitest';
import {MdbaseError,isMdbaseError,revisionOf} from '@mdbase-dev/sdk';
import {NativeEditorGateway} from './src/native-gateway';
import {readyFixture,closeNativeFixtures} from './src/test/native-fixture';
import manifest from './public/.well-known/mdbase-app.json';

const declaration={id:manifest.id,name:manifest.name,origin:'https://editor.mdbase.dev',environment:'lab' as const,manifest};
const gateways:NativeEditorGateway[]=[];
afterEach(()=>{
  for(const gateway of gateways.splice(0))gateway.dispose();
  closeNativeFixtures();
  vi.restoreAllMocks();
});
async function fixture(seed?:Parameters<typeof readyFixture>[1]){
  const f=await readyFixture({},seed);
  const gateway=new NativeEditorGateway(f.mdbase,f.connection,declaration);
  gateways.push(gateway);
  return {...f,gateway};
}
function definition(name:string){
  return '---\nkind: mdbase.type\nname: '+name+'\nversion: 1\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n';
}
const path='_types/note.md',source=definition('note'),document=source+'Notebook.\n';
const pack={
  manifest:{kind:'mdbase.type-pack',id:'dev.mdbase.notes',version:'1.0.0',
    resources:[{kind:'type',mode:'managed',source:'note.md',target:path,digest:revisionOf(document)}]},
  resources:[{source:'note.md',document}],provides:[]
} as const;
const isConflict=(error:unknown)=>isMdbaseError(error,'conflict');

it('a names-only fallback still identifies which version of the type was read',async()=>{
  const {client,gateway}=await fixture(r=>r.seedResource(path,source));
  vi.spyOn(client,'describe').mockRejectedValueOnce(new MdbaseError({
    code:'upgrade_required',recovery:'upgrade',message:'no definitions'
  }));
  const info=await gateway.describe();
  expect(info.typing).toBe('names_only');
  expect(info.types).toEqual([{name:'note',path,schema:{},extensions:{},version:1,revision:revisionOf(source)}]);
});

it.each(['cursor_stale','cursor_expired'])('restarts a search on %s, drops the obsolete page and filters the new one',async reason=>{
  const {client,gateway}=await fixture(r=>{
    for(const [title,body] of [['ideas','a needle\n'],['other','common thread\n'],['plan','needle and thread\n']])
      r.seed({path:'notes/'+title+'.md',types:['note'],frontmatter:{title},body});
  });
  const query=client.query.bind(client);
  const calls=vi.spyOn(client,'query').mockImplementationOnce(async()=>{
    const page=await query({limit:1});
    return {...page,records:[{...page.records[0],path:'retired.md'}],cursor:'retired',hasMore:true};
  }).mockRejectedValueOnce(new MdbaseError({code:'invalid_request',reason,recovery:'fix_request',message:'restart'}));
  expect(await gateway.searchBodies('needle')).toEqual(['notes/ideas.md','notes/plan.md']);
  expect(calls.mock.calls.map(([request])=>request.cursor)).toEqual([undefined,'retired',undefined]);
});

it('saves a valid type, checks duplicate and stale writes and refuses an incomplete definition',async()=>{
  const {gateway,client}=await fixture();
  const doc=definition('task'),next=doc+'Tasks.\n';
  const type=await gateway.createType(doc);
  expect(type).toMatchObject({name:'task',path:'_types/task.md',revision:revisionOf(doc),document:doc});
  expect(await gateway.readType('task')).toEqual(type);
  await expect(gateway.createType(doc)).rejects.toSatisfy(isConflict);
  const saved=await gateway.updateType(type,next);
  expect(saved.revision).toEqual(revisionOf(next));
  await expect(gateway.updateType(type,doc+'Stale.\n')).rejects.toSatisfy(isConflict);
  await expect(gateway.updateType(saved,'---\nkind: mdbase.type\nname: task\n---\n')).rejects.toMatchObject({code:'invalid_record'});
  expect((await client.resources.get('_types/task.md')).text).toBe(next);
});

it('the real pack assessment and guarded write install a reviewed definition and lock',async()=>{
  const {gateway,client}=await fixture(r=>r.seedResource(path,source));
  const existing=await gateway.assessTypePack(pack);
  expect(existing).toMatchObject({status:'conflict',applicable:false,resources:[{action:'conflict',currentDigest:revisionOf(source)}]});
  const adopt={[path]:revisionOf(source)};
  const plan=await gateway.assessTypePack(pack,adopt);
  expect(plan).toMatchObject({applicable:true,resources:[{action:'update',adoptedFromDigest:adopt[path]}]});
  const result=await gateway.applyTypePack(pack,plan,adopt);
  expect(result.receipt).toMatchObject({id:pack.manifest.id,installedBy:'dev.mdbase.editor'});
  expect((await client.resources.get('mdbase.lock.yaml')).text).toContain(pack.manifest.id);
  expect((await client.resources.get(path)).text).toBe(document);
});

it('a concurrent edit invalidates review and leaves both resources intact',async()=>{
  const {gateway,client}=await fixture(r=>r.seedResource(path,source));
  const adopt={[path]:revisionOf(source)};
  const reviewed=await gateway.assessTypePack(pack,adopt);
  await gateway.updateType(await gateway.readType('note'),source+'New edit.\n');
  await expect(gateway.applyTypePack(pack,reviewed,adopt)).rejects.toMatchObject({code:'conflict'});
  expect((await client.resources.get(path)).text).toBe(source+'New edit.\n');
  await expect(client.resources.get('mdbase.lock.yaml')).rejects.toMatchObject({code:'not_found'});
});
