// Each phase starts with fresh handles. In Chrome the harness also closes
// and replaces the entire page between phases.
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {wasmEngine} from '../../lib/index.mjs';
import {openBrowserFiles,openBrowserReplicas} from '../../lib/browser.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';
import {packBackup,openBackup} from '../../lib/backup.mjs';

const path='survey/current.bin',moved='old/river.bin';
const initial={files:{'Index.md':'[Survey](survey/current.bin)\n'}};
const check=(condition,detail)=>{if(!condition)throw Error(detail);};
export const phases=['queue','send','interrupted','resume','offline','change','return','history'];
export const ids=()=>({collection:sdk.uuidv7(),a:sdk.uuidv7(),b:sdk.uuidv7()});
export async function phase(wasm,keys,action){
  check(phases.includes(action),'bad phase');
  const engine=await wasmEngine(wasm);
  const {collection}=keys;
  const name=['interrupted','resume','offline','change'].includes(action)?'b':'a';
  const database=keys[name],first=action==='queue'||action==='interrupted';
  const localOnly=action==='offline',handles=[];
  const keep=value=>{handles.unshift(value);return value;};
  const data=new Uint8Array(2*1024*1024+83);
  for(let i=0;i<data.length;i++)data[i]=(i*17)%251;
  const revision=sdk.revisionOf(data),next=data.slice(100,301);
  const matches=(a,b)=>a instanceof Uint8Array&&a.length===b.length&&a.every((x,i)=>x===b[i]);
  try{
    const db=keep(await openBrowserReplicas(wasm,{database}));
    const peer=keep(first?await db.create('local',{collection,device:database,initial}):await db.open('local'));
    const files=keep(await openBrowserFiles({database}));
    let sharedFiles,log;
    if(!localOnly){
      const common=keep(await openBrowserReplicas(wasm,{database:collection}));
      log=keep(action==='queue'?await common.createLog('log',{collection,initial}):await common.openLog('log'));
      sharedFiles=keep(await openBrowserFiles({database:collection}));
      if(action==='interrupted'){
        sharedFiles.get=async()=>{throw Error('connection interrupted');};
      }
    }
    const host=keep(await openSdkHost(sdk,engine,peer,{log,online:false,files,sharedFiles}));
    const client=keep(await host.client());
    if(action==='queue'){
      const ticket=await client.files.upload(path,data);
      check(ticket.state==='pending'&&log.head.seq===0,'expected a disconnected upload');
      check(!await sharedFiles.has(revision),'leaked offline bytes');
    }else if(action==='send'){
      check(peer.pending===1,'lost pending write');
      const result=await host.sync();
      check(result.files.published.bytes===data.length&&result.head.seq===1,'did not publish the pending file');
    }else if(action==='interrupted'){
      let failed;
      try{await host.sync();}catch(e){failed=e;}
      check(failed?.message==='connection interrupted'&&!host.online,'interruption was not reported');
      check(peer.head.seq===1&&!await files.has(revision),'lost metadata or accepted incomplete bytes');
      check((await client.files.get({path})).state==='remote','missing content must be remote');
    }else if(action==='resume'){
      check(peer.head.seq===1&&!await files.has(revision),'failed transfer survived as materialized');
      const result=await host.sync();
      check(result.receipts.length===0&&result.files.fetched.bytes===data.length,'failed to recover at unchanged head');
      check((await host.sync()).files.fetched.count===0,'duplicate download');
    }else if(action==='offline'){
      const item=await client.files.get({path});
      check(!host.online&&item.state==='materialized','unexpected offline state');
      check(matches(await client.files.download(item),data),'corrupt offline download');
      const refs=await client.get({path:'Index.md'},{include:{links:true}});
      check(refs.links[0]?.resolution.target===item.id,'lost link identity');
    }else if(action==='change'){
      const item=await client.files.get({path});
      await client.files.upload(path,next,{fileId:item.id,ifRevision:item.digest});
      await client.files.move(await client.files.get(item.id),moved,{updateRefs:true});
      const result=await host.sync({limit:1});
      check(result.files.published.bytes===next.length&&result.head.seq===3,'replacement or move missing');
    }else if(action==='return'){
      const result=await host.sync({limit:1});
      check(result.files.fetched.bytes===next.length&&result.head.seq===3,'did not receive updated bytes');
      const item=await client.files.get({path:moved});
      check(matches(await client.files.download(item),next),'replacement differs');
      const doc=await client.get({path:'Index.md'},{include:{body:true,links:true}});
      check(doc.body==='[Survey](old/river.bin)\n'&&doc.links[0]?.resolution.target===item.id,'broken link');
    }else{
      const backup=await openBackup(engine,await packBackup(engine,await log.serialize(),sharedFiles));
      check(matches(backup.get(revision),data)&&matches(backup.get(sdk.revisionOf(next)),next),'missing backup version');
    }
    return {action,seq:peer.head.seq,pending:peer.pending};
  }finally{for(const item of handles)await item.close();}
}
