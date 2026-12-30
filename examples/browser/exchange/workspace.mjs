// The same two file editors run in the offline worker and the integration
// tests. The controls never manufacture receipts, conflict sides or hashes.
import {wasmReplicas} from '../../../lib/replica-session.mjs';
import {hostedReplicas} from '../../../lib/saved-replica.mjs';
import {openDatabase} from '../../../lib/browser-idb.mjs';
import {formatReply,parse} from '../../../lib/engine.mjs';

const names=['field','desk','log'];
const id='maps',path='Tasks/Print maps.md',back='Itinerary.md';
const message=code=>Object.assign(Error(code),{code});
const assert=(condition,code)=>{if(!condition)throw message(code);};
const loss=message('reply_lost');

export function expedition(tasks){
  const files={[path]:tasks[path],'_types/task.md':tasks['_types/task.md'],'mdbase.yaml':tasks['mdbase.yaml'],
    [back]:'Pack [[Tasks/Print maps|the paper maps]] for the ridge.\n'};
  return {collection:'creek-survey',initial:{files,ids:{[id]:path,index:back}}};
}
async function record(peer){
  const current=await peer.holder(id);
  assert(current?.path,'missing_task');
  const r=await peer.record(current.path);
  assert(r.valid&&typeof r.frontmatter?.title==='string'&&['open','done'].includes(r.frontmatter.status)
    &&r.types.includes('task'),'invalid_task');
  return r;
}
function revision(peer){return {id:peer.info.id,version:peer.version};}
function check(peer,expected){
  assert(expected?.id===peer.info.id&&expected.version===peer.version,'concurrent_modification');
}
async function edit(peer,{title,body,status},expected){
  check(peer,expected);
  const r=await record(peer);
  const patch={};
  title=title.trim();
  assert(title,'missing_title');
  assert(['open','done'].includes(status)&&typeof body==='string','invalid_task');
  if(title!==r.frontmatter.title)patch.title=title;
  if(status!==r.frontmatter.status)patch.status=status;
  assert(body!==r.body||Object.keys(patch).length,'unchanged');
  const plan=await peer.plan({op:'update',path:r.path,patch,...(body!==r.body?{body}:{})});
  assert(plan.valid,plan.error?.code??'invalid_task');
  // Model an offline Markdown editor. Blood prepares and validates the
  // file, then reconciles the exact before/after pair against later versions.
  return {op:'document',id,base:{path:r.path,document:r.document},
    new:{path:r.path,document:plan.results[0].document}};
}
async function queue(peer,ops,expected,source='api'){
  check(peer,expected);
  const result=await peer.submit(crypto.randomUUID(),ops,{ifVersion:expected.version,source,clock_ms:Date.now()});
  if(result.state!=='pending')throw message(result.problem?.reason??result.problem?.code??result.state);
  return result;
}
function rename(from,name){
  name=name.trim().replace(/\.md$/i,'');
  assert(name&&name.length<=90&&!/[\/\\:*?"<>|[\]\0-\x1f#^]/.test(name)&&!name.startsWith('.'),'invalid_filename');
  const to='Tasks/'+name+'.md';
  assert(to!==from,'unchanged');
  return {op:'rename',id,from,to,update_refs:true};
}
async function summary(peer){
  const r=await record(peer),linked=await peer.holder('index');
  const v=await peer.view();
  return {at:revision(peer),head:peer.head,pending:peer.pending,path:r.path,document:r.document,body:r.body,
    title:r.frontmatter.title,status:r.frontmatter.status,backlink:linked?.document??'',
    deferred:v.deferred,refused:Object.values(v.rejections).map(item=>({reason:item.problem?.reason??item.problem?.code,
      mutation:item.mutation,request:formatReply(item.request,2)}))};
}
function describe(entry){
  const ops=entry.request.mutation.ops;
  const verb=ops.some(op=>op.op==='conflict_dismiss')?'Resolve conflict':
    ops[0]?.op==='rename'?'Move to '+ops[0].to:
    ops[0]?.op==='document'?'Edit document':ops.map(op=>op.op).join(', ');
  return {seq:entry.previous.seq+1,device:entry.request.origin,id:entry.request.id,hash:entry.hash,verb};
}

export async function openExchange(bytes,samples,storage=openDatabase){
  const factory=await wasmReplicas(bytes);
  const adapter=await storage('creek-survey-v1','mdbase-blood-replicas');
  return createExchange(factory,hostedReplicas(factory,adapter),expedition(samples.tasks));
}

export async function createExchange(factory,library,seed) {
  let peers;
  async function resume(name){
    const open=name==='log'?library.openLog:library.open;
    try{return await open(name);}catch(e){if(e.code!=='not_found')throw e;}
    try{
      return name==='log'?await library.createLog(name,seed):await library.create(name,{...seed,device:name});
    }catch(e){
      if(e.code==='already_exists')return open(name);
      throw e;
    }
  }
  async function closePeers(){
    for(const peer of Object.values(peers))await peer.close();
  }
  async function start(){
    peers={};
    try{
      for(const name of names)peers[name]=await resume(name);
      // A reset between opens must not mix generations in one view.
      const heads=await library.list();
      for(const name of names)assert(heads.some(h=>h.name===name&&h.id===peers[name].info.id),'concurrent_modification');
    }
    catch(e){await closePeers();library.close();throw e;}
  }
  await start();
  const get=name=>{assert(names.includes(name),'invalid_name');return peers[name];};
  function checkAll(at){for(const name of names)check(peers[name],at?.[name]);}
  function together(){
    return names.every(name=>{
      const p=peers[name];
      return !p.pending&&p.head.seq===peers.log.head.seq&&p.head.hash===peers.log.head.hash;
    });
  }
  async function snapshot(){
    const {log,field,desk}=peers;
    const v=await log.view();
    const entries=parse(await log.serialize()).entries;
    return {at:Object.fromEntries(names.map(k=>[k,revision(peers[k])])),head:log.head,
      together:together(),conflicts:v.conflicts,history:entries.slice(-20).reverse().map(describe),
      field:await summary(field),desk:await summary(desk)};
  }
  async function sync(name,drop=false){
    const {log}=peers;
    const peer=get(name);
    assert(peer!==log,'invalid_name');
    return peer.sync(drop?{read:log.read.bind(log),async append(packet){
      const result=await log.append(packet);
      if(result.status==='applied')throw loss;
      return result;
    }}:log);
  }
  async function both(drop=false){
    await sync('field',drop);await sync('desk',drop);await sync('field',drop);
  }
  async function load(archive){
    // Never replace this log or its pending peers. Verify the whole file
    // in a disposable session, then append one atomic extension.
    const {log}=peers;
    const incoming=await factory.openReplicaLog({archive});
    try{
      assert(incoming.collection===log.collection,'wrong_collection');
      assert(incoming.head.seq-log.head.seq<=64,'too_many');
      const {packet}=await incoming.read(log.head);
      assert(packet.entries.length+log.head.seq===incoming.head.seq,'diverged');
      await record(incoming);
      if(!packet.entries.length)return 0;
      const reply=await log.append(packet);
      assert(reply.status==='applied','diverged');
      return packet.entries.length;
    }finally{await incoming.close();}
  }
  async function resolve({mutation,choices}){
    assert(together(),'needs_sync');
    const {field,log}=peers;
    const conflicts=(await log.view()).conflicts.filter(x=>x.mutation===mutation&&x.conflict.id===id);
    assert(conflicts.length&&conflicts.length===choices.length,'missing_conflict');
    const r=await record(field),patch={};
    const update={op:'update',id,if_revision:r.revision,patch};
    for(const [i,{conflict:c}] of conflicts.entries()){
      const side=choices[i];
      if(side==='current')continue;
      assert(side==='kept'||side==='lost','invalid_side');
      if(c.kind==='body'&&typeof c[side]?.text==='string')update.body=c[side].text;
      else if(c.kind==='field'&&['title','status'].includes(c.field)&&typeof c[side]?.value==='string')
        patch[c.field]=c[side].value;
      else throw message('unsupported_side');
    }
    const ops=[{op:'conflict_dismiss',id,mutation}];
    if(Object.keys(patch).length||update.body!==undefined)ops.unshift(update);
    const submitted=await queue(field,ops,revision(field));
    await both();
    const receipt=await field.receipt(submitted.mutation);
    assert(receipt.state==='confirmed',receipt.problem?.reason??'not_confirmed');
  }
  async function scenario(name){
    assert(name==='move'||name==='titles','invalid_example');
    assert(together()&&!(await peers.log.view()).conflicts.length,'needs_sync');
    const {field,desk}=peers;
    const r=await record(field);
    const same={body:r.body,status:r.frontmatter.status};
    const suffix=field.head.seq?' · '+(field.head.seq+1):'';
    const a=revision(field),b=revision(desk);
    const op1=await edit(field,{...same,title:'Print creek map'+suffix},a);
    const op2=name==='move'?rename(r.path,'Ridge map'+suffix):await edit(desk,{...same,title:'Print ridge map'+suffix},b);
    // Deliberately separate commits. If writing the second peer fails, the
    // first peer's queued edit is still visible, exportable and syncable.
    await queue(field,op1,a,'external');
    await queue(desk,op2,b,name==='move'?'api':'external');
  }
  async function run(kind,args={}){
    if(kind==='close'){await closePeers();library.close();return;}
    if(kind==='snapshot')return snapshot();
    if(kind==='export'){
      const peer=get(args.name);
      check(peer,args.at?.[args.name]);
      return {text:await peer.serialize()};
    }
    if(kind==='refresh'){for(const name of names)await peers[name].refresh();return;}
    checkAll(args.at);
    switch(kind){
      case 'reset':
        await library.removeMany(names.map(name=>peers[name].info));
        await closePeers();await start();break;
      case 'scenario':await scenario(args.example);break;
      case 'save':
      case 'rename':{
        const p=get(args.name);
        assert(p!==peers.log,'invalid_name');
        const expected=args.at[args.name];
        if(kind==='save')await queue(p,await edit(p,args.doc,expected),expected,'external');
        else await queue(p,rename((await record(p)).path,args.filename),expected);
        break;
      }
      case 'sync':
        if(args.drop)assert(args.name==='both'?peers.field.pending||peers.desk.pending:get(args.name).pending,'empty_queue');
        try{
          if(args.name==='both')await both(args.drop);
          else await sync(args.name,args.drop);
        }catch(e){if(e===loss)return {lost:true};throw e;}
        break;
      case 'resolve':await resolve(args);break;
      case 'import':return {appended:await load(args.text)};
      default:throw message('invalid_action');
    }
  }
  return run;
}
