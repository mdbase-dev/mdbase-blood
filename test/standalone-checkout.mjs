import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {parse,formatReply} from '../lib/engine.mjs';

export const binary=process.env.MDBASE_PEER_BINARY||'build/mdbase-local';
export function checkout(root,action,input,write=false) {
  const args=['checkout',action,root];
  // A command refused without --apply exits before reading stdin. Pass
  // small unprivileged test requests inline so a closed pipe cannot mask
  // the real exit code and error. Writes still exercise the stdin form.
  const payload=input===undefined?undefined:formatReply(input);
  const inline=!write&&payload!==undefined&&Buffer.byteLength(payload)<65536;
  if(payload!==undefined)args.push(inline?payload:'-');
  if(write)args.push('--apply');
  const result=spawnSync(binary,args,{encoding:'utf8',input:inline?undefined:payload,
    timeout:60000,maxBuffer:100*1024*1024});
  assert.ifError(result.error);
  assert.equal(result.signal,null,result.stderr);
  const reply=parse(result.stdout);
  if(result.status!==0) {
    assert.equal(result.status,1,result.stderr);
    throw Object.assign(Error(action+' '+formatReply(reply.error)),reply.error);
  }
  return reply;
}
export const write=(root,action,input)=>checkout(root,action,input,true);
export const submit=(root,id,...ops)=>write(root,'submit',{id,mutation:{ops}});

export function killCheckout(root,cut,action,options) {
  let input=action==='init'||action==='resolve'||action==='submit'?options:{};
  if(action==='save'){
    const payload=JSON.parse(readFileSync(join(root,'.mdbase/blood-replica/checkout.json'),'utf8')).payload;
    const ids=payload.disk.ids;
    const at=path=>Object.keys(ids).find(key=>ids[key]===path);
    input={id:'rename',mutation:{ops:[
      {op:'rename',id:at('A.md'),from:'A.md',to:'C.md',update_refs:true},
      {op:'delete',id:at('D.md')},
    ]}};
    action='submit';
  }
  const result=spawnSync('build/host-probe',['checkout',action,root,'-','--apply'],{
    encoding:'utf8',input:formatReply(input),timeout:60000,
    env:{...process.env,MDBASE_TEST_KILL_AFTER:cut==='submitted'?'peer-commit':cut}
  });
  assert.ifError(result.error);
  assert.equal(result.signal,'SIGKILL',[action,cut,result.stderr,result.stdout].join(' '));
}
