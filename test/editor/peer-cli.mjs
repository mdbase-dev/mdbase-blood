import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';

// Run the real CLI in an empty private directory. No implicit --apply on
// previews. Treat any diagnostic in a binary response as a failed export.
export function peerFolder(t){
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','peer-restore-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cli=resolve(process.env.MDBASE_PEER_BINARY||'build/mdbase-local');
  const probe=resolve(process.env.MDBASE_PEER_PROBE||'build/host-probe');
  function call(command,file,options,{apply=false,input,error,cut,kind='peer'}={}){
    const raw=command==='backup'||command==='get-file';
    const args=[kind,command,file];
    if(options!==undefined)args.push(JSON.stringify(options));
    if(apply)args.push('--apply');
    const result=spawnSync(cut?probe:cli,args,{cwd:root,input,timeout:30000,maxBuffer:136*1024*1024,
      env:cut?{...process.env,MDBASE_TEST_KILL_AFTER:'peer-'+cut}:process.env});
    assert.ifError(result.error);
    const message=[command,file,cut,result.stderr,result.stdout.subarray(0,300)].join(' ');
    assert.equal(result.signal,cut?'SIGKILL':null,message);
    if(cut)return;
    assert.equal(result.status,error?1:0,message);
    if(raw){
      if(!error)return new Uint8Array(result.stdout);
      assert.equal(result.stdout.length,0,'binary output must be empty on error');
    }
    const answer=JSON.parse(raw?result.stderr:result.stdout);
    if(error)assert.equal(answer.error?.code,error,message);
    else assert.equal(answer.valid,true,message);
    return answer;
  }
  const write=(command,file,options,input)=>call(command,file,options,{apply:true,input});
  return {root,call,write};
}
