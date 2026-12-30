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
    ReplicaFolder.open(engine,root);
  try{
    if(action==='save'){
      const ids=host.view().visible.ids;
      const at=path=>Object.keys(ids).find(key=>ids[key]===path);
      host.submit('rename',[{op:'rename',id:at('A.md'),from:'A.md',to:'C.md',update_refs:true},
        {op:'delete',id:at('D.md')}]);
    }else if(action==='review'){
      host.resolveHolds('choice',JSON.parse(process.argv[7]));
    }else if(action==='resolve'){
      const rows=host.view().record_holds;
      host.resolveHolds('answer',rows.map(({id,revision,path})=>({id,revision,how:'use',text:'fixed '+path+'\n'})));
    }else if(action==='capture')host.capture();
  }finally{host.close();}
}
