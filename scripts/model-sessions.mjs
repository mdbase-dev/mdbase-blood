// Independent enumeration through the public asynchronous clients. The
// Blood model tests exercise native functions directly. Here every legal
// order crosses the shipped native process and WASM memory boundaries.
import {strict as assert} from 'node:assert';
import {openSession} from 'mdbase-blood/node';
import {createHash} from 'node:crypto';

const prefixes=new Set();
function* orders(prefix='') {
  prefixes.add(prefix);
  if(prefix.length===6){yield prefix;return;}
  for(const op of 'abABrm'){
    if(prefix.includes(op))continue;
    if('AB'.includes(op)&&!prefix.includes(op.toLowerCase()))continue;
    yield* orders(prefix+op);
  }
}
const all=[...orders()];
assert.equal(all.length,180);
assert.equal(prefixes.size,523);
const note=done=>'---\n# Fieldwork\ndone: '+done+' # preserve this\n---\nCafé survey\n';
const original={'Task.md':note(false),'List.md':'See [[Task]].\n'};
const toggle=(path,done)=>({op:'update',path,patch:{done:!done}});

async function exercise(backend){
  const digest=createHash('sha256');
  let observed=0,edits=0,stale=0;
  for(const order of all){
    const db=await openSession(original,{backend});
    const tickets={};
    let version=1,done=false,path='Task.md';
    try{
      const inspect=async()=>{
        assert.equal(db.version,version);
        const target=path.slice(0,-3);
        const files=await db.snapshot();
        assert.deepEqual(files,{[path]:note(done),'List.md':'See [['+target+']].\n'});
        const results=await db.run([{op:'query',where:'done == false'},
          {op:'evaluate_cel',path,expression:'file.backlinks'}]);
        assert.equal(results.valid,true);
        assert.deepEqual(results.results[0].paths,done?[]:[path]);
        assert.deepEqual(results.results[1].value,['[[/List]]']);
        digest.update(JSON.stringify([order,path,done,version,files[path],files['List.md'],results.results]));
        observed++;
      };
      const probes=async()=>{
        await inspect();
        const change=toggle(path,done);
        const plan=await db.plan(change);
        assert.equal(plan.valid,true);
        assert.deepEqual(plan.changes,{[path]:note(!done)});
        await inspect();
        const failed=await db.run([change,{op:'rename',from:path,to:'List.md'}]);
        assert.equal(failed.valid,false);
        assert.equal(failed.results[1].error.code,'path_conflict');
        await inspect();
        assert.equal((await db.sync({[path]:note(!done)},{ifVersion:0})).error.code,'concurrent_modification');
        await inspect();
      };
      await probes();
      for(const op of order){
        if('ab'.includes(op)){
          const record=await db.read(path);
          assert.equal(record.frontmatter.done,done);
          tickets[op.toUpperCase()]={v:db.version,change:toggle(record.path,record.frontmatter.done)};
        }else if('AB'.includes(op)){
          const {v,change}=tickets[op];
          const reply=await db.run(change,{ifVersion:v});
          if(v===version){
            assert.equal(reply.valid,true);
            version++;edits++;done=!done;
          }else{
            assert.equal(reply.valid,false);
            assert.equal(reply.error.code,'concurrent_modification');
            stale++;
          }
        }else if(op==='m'){
          const answer=await db.run({op:'rename',from:path,to:'Moved.md',update_refs:true});
          assert.equal(answer.valid,true);
          path='Moved.md';version++;
        }else{
          done=!done;
          assert.equal((await db.sync({[path]:note(done)})).valid,true);
          version++;
        }
        await probes();
      }
    }catch(error){
      throw Error(backend+' failed order '+order+' version '+version,{cause:error});
    }finally{await db.close();}
  }
  assert.equal(observed,5040);
  assert.equal(edits+stale,360);
  const result={orders:all.length,prefixes:prefixes.size,observed,edits,stale,sha256:digest.digest('hex')};
  console.log(backend,JSON.stringify(result));
  return result;
}

assert.deepEqual(await exercise('native'),await exercise('wasm'));
