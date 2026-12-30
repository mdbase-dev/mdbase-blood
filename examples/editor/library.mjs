// The same browser and SDK modules shipped with the engine. This integration
// is staged next to the original Editor sources by scripts/editor.
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {openBrowserReplicas,openBrowserFiles} from '../../lib/browser.mjs';
import {parse,wasmEngine} from '../../lib/engine.mjs';
import {openSdkHost} from '../../lib/sdk.mjs';
import {ReplicaLog} from '../../lib/replica.mjs';
import {openBackup,packBackup,zipBackup} from '../../lib/backup.mjs';

const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const maxBytes=64*1024*1024;
const check=(ok,text)=>{if(!ok)throw Error(text);};
const notebook='local/';
const historyName=id=>'history/'+id;
const bytes=text=>new TextEncoder().encode(text).length;

function guardPath(path,seen){
  check(typeof path==='string'&&path.length>0&&
    !/[\x00-\x1f\x7f-\x9f\\:<>?"|*]/.test(path)&&
    path.split('/').every(part=>part&&!part.startsWith('.')&&part!=='__proto__'&&part!=='constructor'&&part!=='prototype'),
    'Unsupported file name in the collection');
  const lower=path.normalize('NFC').toLowerCase();
  check(!seen.has(lower),'Two paths would export to the same name.');
  for(let i=lower.indexOf('/');i>=0;i=lower.indexOf('/',i+1)){
    const dir=lower.slice(0,i);
    check(seen.get(dir)!=='file','A file and a directory share the same name.');
    seen.set(dir,'directory');
  }
  seen.set(lower,'file');
}
function label(name){
  const value=name.trim();
  check(value.length>0&&value.length<=78&&!/[\x00-\x1f\x7f/\\]/.test(value),'Choose a collection name without slashes.');
  return value;
}

export function inspectFolder(files){
  const selected=[],seen=new Map(),nested=new Set();
  let total=0,ignored=0;
  const items=Array.from(files,file=>{
    const relative=file.webkitRelativePath||file.name;
    const path=relative.includes('/')?relative.slice(relative.indexOf('/')+1):relative;
    if(path.endsWith('/mdbase.yaml'))nested.add(path.slice(0,-'/mdbase.yaml'.length));
    return {file,path};
  });
  for(const {file,path} of items){
    const parts=path.split('/');
    check(!parts.includes('..')&&!parts.includes('.'),'Unsupported file name in the collection');
    if(parts.some(part=>part.startsWith('.')||part.toLowerCase()==='node_modules')||
       parts.some((_,i)=>i>0&&nested.has(parts.slice(0,i).join('/')))){
      ignored++;continue;
    }
    guardPath(path,seen);
    total+=file.size;
    selected.push({file,path});
  }
  check(selected.length>0,'Choose a folder with collection files.');
  check(selected.length<=5000&&total<=maxBytes,'This local importer accepts up to 5,000 files and 64 MiB.');
  return {selected,ignored,total};
}

export async function openLibrary(bytesOrModule,{database='mdbase-blood-local-editor-v1'}={}){
  const engine=await wasmEngine(bytesOrModule);
  const databaseHandle=await openBrowserReplicas(bytesOrModule,{database});
  const objects=await openBrowserFiles({database});
  async function list(){
    const all=await databaseHandle.list();
    return all.filter(row=>row.kind==='peer'&&row.name.startsWith(notebook))
      .map(row=>({...row,label:row.name.slice(notebook.length)}));
  }
  async function checkName(name){
    name=label(name);
    check(!(await list()).some(row=>row.label.toLowerCase()===name.toLowerCase()),
      'A collection already has this name. Choose a different one.');
    return name;
  }
  async function materialized(state,store){
    for(const {content} of Object.values(state.objects??{})){
      const file=await store.get(content.revision);
      check(file?.byteLength===content.size,'This log needs attachment bytes that are absent here. Choose a full backup instead.');
    }
  }
  async function publish(name,initial,archive){
    name=await checkName(name);
    const device=sdk.uuidv7(),collection=archive?parse(archive).collection:sdk.uuidv7();
    // Publish the device last. A collection cannot be selected until its
    // complete, replayable history is available.
    const log=await databaseHandle.createLog(historyName(device),archive?{archive}:{collection,initial});
    let peer;
    try{
      if(archive){
        const view=await log.view();
        await materialized(view.confirmed,objects);
      }
      peer=await databaseHandle.create(notebook+name,{device,collection,initial});
      return name;
    }catch(error){
      await databaseHandle.remove(log.info);
      throw error;
    }finally{await peer?.close();await log.close();}
  }
  async function fromFolder(name,plan){
    name=await checkName(name);
    const files=Object.create(null),mtimes=Object.create(null),attachments=Object.create(null);
    const {selected}=inspectFolder(plan.selected.map(item=>item.file));
    const configFile=selected.find(item=>item.path==='mdbase.yaml')?.file;
    check(!configFile||configFile.size<=1<<20,'The mdbase configuration exceeds 1 MiB.');
    const settings=configFile?new Uint8Array(await configFile.arrayBuffer()):undefined;
    const inventory=engine({op:'backup_inventory',...(settings?{config:decoder.decode(settings)}:{}),
      files:selected.map(({path,file})=>({path,size:file.size}))});
    check(inventory.valid,'Cannot copy this collection. Check file names, settings and sizes ('+
      (inventory.error?.code??'invalid inventory')+').');
    for(const [i,{file,path}] of selected.entries()){
      const kind=inventory.kinds[i];
      const data=file===configFile?settings:new Uint8Array(await file.arrayBuffer());
      check(data.byteLength===file.size,'A file changed during import.');
      if(kind==='text'){
        files[path]=decoder.decode(data);
        mtimes[path]=file.lastModified??0;
      }else{
        const revision=sdk.revisionOf(data);
        await objects.put(revision,data);
        attachments[sdk.uuidv7()]={path,kind,
          content:{kind:'blob',size:data.length,revision,blob_id:revision.slice(7),id_epoch:0,part_size:1<<20}};
      }
    }
    return publish(name,{files,mtimes,objects:attachments});
  }
  async function readTransfer(input){
    if(input instanceof Uint8Array){
      const backup=await openBackup(engine,input);
      return {archive:backup.archive,backup};
    }
    check(typeof input==='string'&&bytes(input)<=maxBytes,'Choose a log up to 64 MiB.');
    return {archive:input};
  }
  async function fromLog(name,input){
    name=await checkName(name);
    const {archive,backup}=await readTransfer(input);
    const log=ReplicaLog.restore(engine,archive);
    await backup?.restoreFiles(objects);
    return publish(name,parse(log.serialize()).initial,archive);
  }
  async function open(name){
    name=label(name);
    const peer=await databaseHandle.open(notebook+name);
    let log,host,client;
    async function close(){
      await client?.close();
      await host?.close();
      await peer.close();
      await log?.close();
    }
    try{
      log=await databaseHandle.openLog(historyName(peer.device));
      check(peer.collection===log.collection,'The selected collection and its history do not match.');
      // Read the checked prefix back even when an earlier window closed
      // between persisting a checkpoint and processing its acknowledgement.
      await peer.sync(log,{rounds:4096});
      host=await openSdkHost(sdk,engine,peer,{log,files:objects,rooms:true});
      client=await host.client();
      async function snapshot(){
        await log.refresh();
        await peer.refresh();
        await host.sync({rounds:4096});
        const view=await peer.view();
        check(view.head.hash===log.head.hash,'The log advanced during the save. Try again.');
        check(!view.pending&&!view.deferred.length,'Finish saving local edits before exporting.');
        return view.visible;
      }
      async function folderZip(){
        // Current paths alone. Historical attachment bytes might be absent
        // when the user opened a JSON log instead of a full backup.
        const {files,objects:assets,ids}=await snapshot();
        const initial={files,ids,pinned_roles:true};
        if(assets)initial.objects=assets;
        const live=new ReplicaLog(engine,{collection:peer.collection,initial});
        return zipBackup(bytesOrModule,await packBackup(engine,live,objects));
      }
      async function history(){
        await snapshot();
        return log.serialize();
      }
      async function backup(){
        return packBackup(engine,await history(),objects);
      }
      async function review(input){
        const {archive,backup}=await readTransfer(input);
        const incoming=ReplicaLog.restore(engine,archive);
        check(incoming.collection===log.collection,'That file belongs to another collection. You can open it as a copy.');
        const before=await snapshot(),version=log.version;
        incoming.read(log.head,{limit:1});
        const added=incoming.head.seq-log.head.seq;
        check(added>0,'This collection already has every change in that file.');
        const after=incoming.view().confirmed;
        await materialized(after,backup??objects);
        const sources=state=>{
          const map=new Map(Object.entries(state.files));
          for(const {path,content} of Object.values(state.objects??{}))map.set(path,content.revision);
          return map;
        };
        const a=sources(before),b=sources(after);
        const changes=[];
        for(const path of new Set([...a.keys(),...b.keys()])){
          if(a.get(path)===b.get(path))continue;
          changes.push({path,kind:!a.has(path)?'Added':!b.has(path)?'Removed':'Changed'});
        }
        return {added,changes,async apply(){
          // Let Editor drain gestures made while the review was open.
          // A changed local prefix invalidates the review, including on
          // another tab. Blob writes happen before publishing references.
          await snapshot();
          check(version===log.version,'The collection changed. Review that file again.');
          await backup?.restoreFiles(objects);
          const result=await log.extend(archive,{ifVersion:version});
          await host.sync({rounds:4096});
          return result;
        }};
      }
      return {name,client,host,peer,log,engine,close,folderZip,history,backup,review};
    }catch(error){await close();throw error;}
  }
  return {list,open,fromFolder,fromLog,create:(name,files={},mtimes={})=>publish(name,{files,mtimes}),
    close(){objects.close();databaseHandle.close();}};
}
