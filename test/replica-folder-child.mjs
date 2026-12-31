import {ReplicaFolder} from 'mdbase-blood/replica-folder';
import {StoredReplica} from 'mdbase-blood/replica-store';
import {loadEngine} from 'mdbase-blood/node';

export async function interruptReplica(root,backend,action,stop){
  const engine=await loadEngine(backend);
  const submit=StoredReplica.prototype.submit;
  StoredReplica.prototype.submit=function(...args){
    const result=submit.apply(this,args);
    stop('submitted');
    return result;
  };
  const host=action==='init'?ReplicaFolder.create(engine,root,{device:'client',collection:'test'}):
    action==='init-files'?ReplicaFolder.create(engine,root,{device:'client',collection:'test',attachments:true}):
    ReplicaFolder.open(engine,root);
  try{
    if(action==='submit'){
      const {id,mutation:{ops,...options}}=JSON.parse(process.argv[7]);
      host.submit(id,ops,options);
    }else if(action==='save'){
      const ids=host.view().visible.ids;
      const at=path=>Object.keys(ids).find(key=>ids[key]===path);
      host.submit('rename',[{op:'rename',id:at('A.md'),from:'A.md',to:'C.md',update_refs:true},
        {op:'delete',id:at('D.md')}]);
    }else if(action==='files'){
      const {ids,objects}=host.view().visible;
      const at=path=>Object.keys(objects).find(key=>objects[key].path===path);
      const file=path=>({id:at(path),if_revision:objects[at(path)].content.revision});
      host.submit('files',[{op:'rename',id:Object.keys(ids).find(key=>ids[key]==='A.md'),from:'A.md',to:'C.md',update_refs:true},
        {op:'file_move',from:'one.png',to:'art/moved.png',update_refs:false,...file('one.png')},
        {op:'file_delete',...file('two.bin')}]);
    }else if(action==='review'){
      host.resolveHolds('choice',JSON.parse(process.argv[7]));
    }else if(action==='resolve'){
      const rows=host.view().record_holds;
      host.resolveHolds('answer',rows.map(({id,revision,path})=>({id,revision,how:'use',text:'fixed '+path+'\n'})));
    }else if(action==='capture')host.capture();
  }finally{host.close();}
}
