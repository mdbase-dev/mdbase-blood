import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {loadEngine} from '../lib/node.mjs';
import {Replica} from 'mdbase-blood/replica';
import {StoredReplica,StoredReplicaLog} from 'mdbase-blood/replica-store';

const engines={wasm:await loadEngine('wasm'),native:await loadEngine('native')};
const script=fileURLToPath(new URL('./replica-crash.mjs',import.meta.url));
const common=['locked','state','before-commit','committed'];
const intervals={
  create:[...common,'seed'],submit:common,append:[...common,'entry-1','entry-2'],
  receive:[...common,'entry-1','entry-2'],reject:common,
};
const options={collection:'trips',device:'a'};
const op={op:'create',id:'n',path:'n.md',body:'Hills\n'};
const next={op:'create',id:'q',path:'q.md',body:'Creek\n'};
const author=new Replica(engines.wasm,options);
author.submit('one',op);author.submit('two',next);
const {packet}=author.offer();
const rival=new Replica(engines.native,{...options,device:'b'});
rival.submit('earlier',{...op,id:'remote',body:'original\n'});
const competing=rival.offer().packet;

for(const [backend,other] of [['native','wasm'],['wasm','native']]){
  for(const [action,points] of Object.entries(intervals))test(backend+' interrupt '+action+' and recover on '+other,t=>{
    const dir=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','replica-crash-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    for(const point of points){
      const path=join(dir,point+'.sqlite');
      const open=()=>action==='append'?new StoredReplicaLog(engines[other],path,{collection:'trips'}):
        new StoredReplica(engines[other],path,options);
      if(action!=='create'){
        const before=open();
        try {
          if(action==='receive'){before.submit('one',op);before.submit('two',next);}
          if(action==='reject'){before.submit('one',op);before.receive(competing);}
        } finally {before.close();}
      }
      const result=spawnSync(process.execPath,['--no-warnings',script,path,backend,action,point],
        {input:JSON.stringify({packet,op}),encoding:'utf8',timeout:60000});
      assert.equal(result.signal,'SIGKILL',point+' '+(result.error||result.stderr));
      const after=open();
      try {
        const committed=point==='committed';
        if(action==='create'){
          assert.equal(after.head.seq,0);
          assert.equal(after.generation,0);
          assert.deepEqual(after.view().visible.files,{});
        } else if(action==='submit'){
          assert.equal(after.pending,Number(committed));
          assert.equal(after.receipt('one')?.state,committed?'pending':undefined);
          assert.equal(after.submit('one',op).state,'pending');
          assert.equal(after.pending,1);
          assert.equal(after.generation,1);
        } else if(action==='reject'){
          assert.equal(after.pending,Number(!committed));
          assert.equal(after.receipt('one').state,committed?'rejected':'pending');
          assert.equal(after.view().visible.files['n.md'],'original\n');
          after.offer();
          assert.equal(after.pending,0);
          assert.equal(after.receipt('one').problem.reason,'path_taken');
          assert.deepEqual(after.view().rejections.one.request.mutation.ops,[op]);
          assert.equal(after.generation,3);
        } else {
          assert.equal(after.head.seq,committed?2:0);
          assert.equal(after.pending,action==='receive'&&!committed?2:0);
          const reply=action==='append'?after.append(packet):after.receive(packet);
          assert.equal(reply.status,committed?'unchanged':'applied');
          assert.equal(after.head.seq,2);
          assert.equal(after.generation,action==='append'?1:3);
          assert.deepEqual(after.view().confirmed.files,{'n.md':'Hills\n','q.md':'Creek\n'});
          assert.equal(after.receipt('one').seq,1);
          assert.equal(after.receipt('two').seq,2);
          assert.equal(after.pending,0);
        }
      } finally {after.close();}
    }
    t.diagnostic(points.length+' real SQLite interruptions checked for '+action);
  });
}
