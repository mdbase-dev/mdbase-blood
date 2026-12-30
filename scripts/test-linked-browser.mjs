// No server. Playwright fulfills the private test origin in a disposable
// context. The Worker can see the real OPFS implementation and no service.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||'playwright');
if(!process.env.CDP||process.env.MDBASE_OPFS_DISPOSABLE!=='1')
  throw Error('Set CDP and MDBASE_OPFS_DISPOSABLE=1 on a disposable desktop');
const browser=await chromium.connectOverCDP(process.env.CDP);
const ctx=await browser.newContext({serviceWorkers:'block'});
const origin='https://local-mdbase-blood.invalid';
const external=[];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const worker=readFileSync('build/linked-worker.mjs');
const sqlite=readFileSync('build/linked-sqlite.wasm');
const headers={'Cache-Control':'no-store','Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'};
try{
  await ctx.route('**/*',async route=>{
    const url=route.request().url();
    if(url===origin+'/')return route.fulfill({headers,contentType:'text/html',
      body:'<!doctype html><html lang="en"><title>mdbase SQLite tests</title><body><pre>Preparing the local database</pre></body></html>'});
    if(url===origin+'/worker.mjs')return route.fulfill({headers,contentType:'text/javascript',body:worker});
    if(url===origin+'/favicon.ico')return route.fulfill({status:204});
    external.push(url.slice(0,120));
    return route.abort();
  });
  const page=await ctx.newPage();
  page.on('pageerror',e=>console.error(e.message.slice(0,240)));
  await page.goto(origin+'/');
  assert.equal(await page.evaluate(()=>isSecureContext&&typeof navigator.storage.getDirectory==='function'),true);
  // Bounded CDP messages work on a remote test machine. Verify the bytes
  // again in Chromium before starting either module.
  for(const [name,bytes] of Object.entries({
    sqlite, reference:readFileSync('build/connect-app-runtime-reference.wasm'),
    blood:readFileSync('build/connect-app-runtime-measured.wasm')
  })){
    const packed=gzipSync(bytes,{level:2});
    for(let i=0;i<packed.length;i+=262144){
      await page.evaluate(part=>{
        (window.pieces??=[]).push(Uint8Array.from(atob(part),c=>c.charCodeAt(0)));
      },packed.subarray(i,i+262144).toString('base64'));
    }
    const digest=await page.evaluate(async key=>{
      const stream=new Blob(window.pieces).stream().pipeThrough(new DecompressionStream('gzip'));
      window.pieces=[];
      const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
      (window.artifacts??={})[key]=bytes;
      return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
    },name);
    assert.equal(digest,sha(bytes));
  }

  const launch=options=>page.evaluate(args=>new Promise((resolve,reject)=>{
    const w=new Worker('/worker.mjs',{type:'module'});
    const fail=issue=>{w.terminate();clearTimeout(timer);reject(new Error(issue));};
    const timer=setTimeout(()=>fail('SQLite Worker timeout'),60000);
    w.onmessage=e=>{
      if(e.data.error)return fail([e.data.error,e.data.detail,e.data.stack].join(' '));
      w.terminate();
      clearTimeout(timer);
      const r=e.data.result;
      document.querySelector('pre').textContent+='\n'+r.engine+' '+(args.commit?'rename '+(r.opened??'at commit'):r.phase+' '+r.opened+' '+r.requests);
      resolve(e.data);
    };
    w.onerror=e=>fail(e.message+' at '+e.filename+':'+e.lineno);
    w.postMessage({...args,sqlite:window.artifacts.sqlite,runtime:window.artifacts[args.engine]});
  }),{...options,sqliteDigest:sha(sqlite)});
  let waits=0;
  // terminate() returns before Chromium necessarily releases sync access
  // handles. Only retry a newly created Worker whose pool open was Busy.
  // No writes, SQL statements, recovery errors or other failures are retried.
  async function reopen(options){
    for(let attempt=0;;attempt++){
      try{return await launch(options);}
      catch(error){
        if(!String(error).includes('IndexError: Busy(app SQLite open failed; recovery required)')||attempt>=5)throw error;
        waits++;
        await new Promise(resolve=>setTimeout(resolve,50*(2**attempt)));
      }
    }
  }
  async function remove(directory){
    const removed=await page.evaluate(async name=>{
      const root=await navigator.storage.getDirectory();
      await root.removeEntry(name,{recursive:true});
      for await(const h of root.values())if(h.name===name)return false;
      return true;
    },directory);
    assert.equal(removed,true);
  }
  const started=Date.now();
  const accounts=()=>page.evaluate(()=>({account:crypto.randomUUID(),installation:crypto.randomUUID()}));
  let exemplar,sequence;
  const interrupts=[];
  for(const engine of ['reference','blood']){
    const peer=engine==='reference'?'blood':'reference';
    const run=await launch({...await accounts(),first:engine,engine,index:-1,commit:true});
    const {points,records,planned}=run.result;
    assert(points.length>0&&points.length<=40&&points.length%2===0);
    assert.deepEqual(points,points.map((_,i)=>i%2===0?'before':'after'));
    const checks={before:run.state.before,after:records};
    if(exemplar)assert.deepEqual(checks,exemplar);
    else exemplar=checks;
    await remove(run.directory);
    console.log('commit trace',engine,points.length/2,'transactions,',planned,'Blood exchanges');
    const observed=[];
    for(let index=0;index<points.length;index++){
      const ids=await accounts();
      const attempt=await launch({...ids,first:engine,engine,index,commit:true});
      assert.equal(attempt.result.blocked,true);
      assert.deepEqual(attempt.result.points,points.slice(0,index+1));
      assert.deepEqual(attempt.state.before,checks.before);
      const restore=await reopen({...ids,state:attempt.state,engine:peer,index:-1,commit:true});
      assert.equal(restore.directory,attempt.directory);
      assert.equal(restore.result.opened,'unclean');
      const at=restore.result.records;
      const which=at[0][0]===checks.before[0][0]?'before':'after';
      assert.deepEqual(at,checks[which],'torn rename '+engine+' at '+index);
      observed.push(which);
      interrupts.push({engine,index,which});
      console.log('commit interruption',engine,index,points[index],'=>',which,'on',peer);
      await remove(attempt.directory);
    }
    if(sequence)assert.deepEqual(observed,sequence,"different commit order");
    else sequence=observed;
    assert(observed.includes('before')&&observed.includes('after'));
    assert.deepEqual(observed,[...observed].sort().reverse(),'rename lost on later cut');
  }
  console.log('commit summary',JSON.stringify({interruptions:interrupts.length,waits,before:interrupts.filter(s=>s.which==='before').length,
    after:interrupts.filter(s=>s.which==='after').length,elapsedMs:Date.now()-started}));
  if(!process.argv.includes('--commit-only')){
    const matrix=[];
    for(const cut of [false,true])for(const first of ['reference','blood']){
      let state, directory;
      const ids=await accounts();
      for(let i=0;i<6;i++){
        const b=(first==='blood')!==Boolean(i%2);
        const engine=b?'blood':'reference';
        // Fresh Workers alternate between the reference and measured runtime.
        // In the interruption pass the first five die before either shutdown.
        const step=await reopen({...ids,state,first,engine,cut:cut&&i<5});
        state=step.state;
        directory??=step.directory;
        assert.equal(directory,step.directory);
        assert.equal(state.turn,i+1);
        assert.equal(step.result.engine,engine);
        assert.equal(step.result.opened,i===0?'fresh':cut?'unclean':'existing');
        assert.equal(step.result.interrupted,cut&&i<5);
        assert.ok(step.result.files>0);
        if(b&&i<5)assert.ok(step.result.requests>0);
        matrix.push(step.result);
        console.log('ok',first,cut?'interrupt':'clean',JSON.stringify(step.result));
      }
      await remove(directory);
    }
    assert.equal(matrix.length,24);
    assert.equal(matrix.filter(s=>s.opened==='unclean').length,10);
    console.log('OPFS summary', JSON.stringify({opens:matrix.length,unclean:matrix.filter(s=>s.opened==='unclean').length,
      plannerRequests:matrix.reduce((sum,x)=>sum+x.requests,0),external:external.length}));
  }
  assert.deepEqual(external,[]);
}finally{
  await ctx.close();await browser.close();
}
