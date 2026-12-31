// Real hosted writers. Kill the process that owns SQLite and the lease.
// An ordinary open, with no knowledge of the writer's options, must decide
// whether the same record has the old contents or the exact committed ones.
import {test} from 'node:test';
import {DatabaseSync,StatementSync} from 'node:sqlite';
import {join} from 'node:path';
import {copyFileSync,existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {edit,path,database,journal,sqlite,open,use,batch,fixture,snapshot,kill,evidence,check} from './publication-fixture.mjs';

const pairs=[['wasm','standalone'],['standalone','wasm'],['native','wasm']];
const before=['published','backup-0','install-0','before-identity','during-identity','before-commit'];
const after=['identity','release-new','retired'];
for(const [writer,reader] of pairs){
  for(const mode of ['delete','wal']){
    test(writer+' single edit with '+mode+' survives nine cuts, opened by '+reader,async t=>{
      for(const cut of [...before,...after]){
        await fixture(reader,mode,async f=>{
          const {root,initial}=f;
          kill(root,writer,cut);
          const committed=after.includes(cut);
          if(cut!=='retired')evidence(root);
          const atDeath=snapshot(root);
          if(committed)assert.notEqual(atDeath.token,initial.token);
          else assert.deepEqual(atDeath,initial);
          const first=await check(f,reader,committed);
          assert.deepEqual(await check(f,writer,committed),first);
        });
      }
      t.diagnostic('9 killed writers');
    });
  }
  test(writer+' restarts a killed '+reader+' recovery, before and after COMMIT',async t=>{
    let n=0;
    for(const committed of [false,true]){
      const cuts=committed?['recovery-claimed','release-new','retired']
        :['recovery-claimed','recovery-unlink','restore-0','release-old','retired'];
      for(const cut of cuts){
        await fixture(reader,'delete',async f=>{
          kill(f.root,writer,committed?'identity':'before-commit');
          kill(f.root,reader,cut,true);
          if(cut!=='retired')evidence(f.root);
          await check(f,writer,committed);
          n++;
        });
      }
    }
    t.diagnostic(n+' double interruptions');
  });
}

for(const [writer,reader] of pairs){
  test(writer+' records an abort and refuses a substituted state store, read by '+reader,async()=>{
    for(const cut of ['install-0','identity']){
      await fixture(reader,'delete',async f=>{
        const {root,initial}=f;
        kill(root,writer,cut);
        const committed=cut==='identity';
        const db=database(root);
        const active=journal(root);
        const saved=readFileSync(join(active,'manifest.json'));
        const visible=readFileSync(path(root));
        // A copy carries the correct prior or committed token, but is a
        // different state database. The original name must be restored.
        renameSync(db,db+'.offline');
        copyFileSync(db+'.offline',db);
        await assert.rejects(use(reader,root,()=>{}),/do not agree|does not match|transaction/i);
        assert.deepEqual(readFileSync(path(root)),visible);
        assert.deepEqual(readFileSync(join(active,'manifest.json')),saved);
        renameSync(db+'.offline',db);
        const atDeath=snapshot(root);
        const done=await check(f,reader,committed);
        assert.notEqual(done.token,initial.token);
        assert.equal(done.token===atDeath.token,committed);
      });
    }
  });
  test(writer+' leaves conflicting bytes available to '+reader+' through either link',async()=>{
    for(const cut of ['install-0','identity']){
      for(const pin of ['0.new','0.old']){
        await fixture(reader,'wal',async f=>{
          const {root}=f;
          kill(root,writer,cut);
          const file=join(journal(root),pin),prior=readFileSync(file);
          const before=snapshot(root);
          writeFileSync(file,'external editor\n');
          for(const side of [reader,writer]){
            await assert.rejects(use(side,root,()=>{}));
            assert.equal(readFileSync(file,'utf8'),'external editor\n');
            evidence(root);
          }
          assert.deepEqual(snapshot(root),before);
          writeFileSync(file,prior);
          await check(f,reader,cut==='identity');
        });
      }
    }
  });
  test(writer+' protects unrelated changes, keeps normal batches and never silently opts in',async()=>{
    await fixture(reader,'delete',async f=>{
      const {root,a,b,initial}=f;
      await assert.rejects(open(writer,root,{commitMode:'unknown'}),/commit.?mode|invalid_input/i);
      await use(writer,root,async c=>{
        writeFileSync(join(root,b.path),'editor\n');
        if(writer==='standalone'){
          const result=await c.call('batch',edit);
          assert.equal(result.error?.code,'conflict',JSON.stringify(result));
        }else await assert.rejects(c.call('batch',edit),{code:'concurrent_modification',path:b.path});
        assert.equal(readFileSync(path(root),'utf8'),a.body);
        assert.equal(readFileSync(join(root,b.path),'utf8'),'editor\n');
        assert(!existsSync(journal(root)));
      },sqlite);
      assert.equal(snapshot(root).token,initial.token);
      await use(writer,root,async c=>{
        await batch(c,{op:'create',path:'C.md',body:'created\n'});
        await batch(c,{op:'rename',target:'C.md',to:'D.md'});
        await batch(c,{op:'delete',target:'D.md'});
        await batch(c,edit.ops[0],{op:'update',target:b.path,body:'both\n'});
      },sqlite);
      assert.equal(snapshot(root).token,initial.token);
      await use(reader,root,c=>batch(c,{op:'update',target:a.path,body:'default\n'}));
      assert.equal(snapshot(root).token,initial.token);
      await use(writer,root,c=>batch(c,{op:'replace',target:a.path,document:'replacement\n'}),sqlite);
      assert.notEqual(snapshot(root).token,initial.token);
      assert.equal(readFileSync(path(root),'utf8'),'replacement\n');
    });
  });
}

for(const backend of ['native','wasm']){
  test(backend+' reconciles ambiguous SQLite COMMIT results using a fresh connection',async()=>{
    for(const committed of [false,true]){
      await fixture('standalone','delete',async f=>{
        const {exec}=DatabaseSync.prototype,{run}=StatementSync.prototype;
        let armed=false,hit=0;
        StatementSync.prototype.run=function(...args){
          const result=run.apply(this,args);
          if(this.sourceSQL.startsWith('UPDATE local_publication SET token='))armed=true;
          return result;
        };
        DatabaseSync.prototype.exec=function(sql){
          if(!armed||sql!=='COMMIT')return exec.call(this,sql);
          armed=false;
          if(committed)exec.call(this,sql);
          hit++;
          throw Error('Injected loss of COMMIT result');
        };
        try{
          await assert.rejects(use(backend,f.root,c=>c.call('batch',edit),sqlite),/reopen/i);
        }finally{
          StatementSync.prototype.run=run;
          DatabaseSync.prototype.exec=exec;
        }
        assert.equal(hit,1);
        evidence(f.root);
        // This PID is still live. A different lock cannot vouch for
        // the writer's exit. Even an identical copy must be refused.
        const lock=join(f.root,'.mdbase','host.lock');
        renameSync(lock,lock+'.offline');
        copyFileSync(lock+'.offline',lock);
        for(const side of ['standalone',backend])
          await assert.rejects(use(side,f.root,()=>{}),/busy|interrupted/i);
        evidence(f.root);
        renameSync(lock+'.offline',lock);
        await check(f,backend,committed);
        await check(f,'standalone',committed);
      });
    }
  });
}

for(const [writer,reader] of pairs){
  test(writer+' refuses changed identity-store rules during a save and recovers on '+reader,async()=>{
    await fixture(reader,'delete',async f=>{
      const {root,initial}=f;
      const schema=sql=>{
        const db=new DatabaseSync(database(root));
        try{db.exec(sql);}finally{db.close();}
      };
      // A store altered after open could otherwise report a successful
      // UPDATE yet restore the previous token before the transaction ends.
      await use(writer,root,async c=>{
        schema('CREATE TRIGGER rewind AFTER UPDATE OF token ON local_publication '+
          'BEGIN UPDATE local_publication SET token=old.token WHERE singleton=1; END');
        if(writer==='standalone'){
          const result=await c.call('batch',edit);
          assert.equal(result.error?.code,'store',JSON.stringify(result));
        }else await assert.rejects(c.call('batch',edit),/reopen|identity store/i);
      },sqlite);
      assert.deepEqual(snapshot(root),initial);
      await assert.rejects(use(reader,root,()=>{}),/unexpected object|identity store/i);
      schema('DROP TRIGGER rewind');
      await check(f,reader,false);
    });
  });
}
