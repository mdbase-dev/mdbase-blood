// Run after make editor-storage on a disposable Chrome desktop. Requests
// never leave the harness. The eight phases share only browser storage.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||'playwright');
if(!process.env.CDP||process.env.MDBASE_IDB_DISPOSABLE!=='1')
  throw Error('Set CDP and MDBASE_IDB_DISPOSABLE=1 on a disposable desktop');
const dir=resolve('.reference/editor');
const {build}=createRequire(resolve(dir,'package.json'))('esbuild');
const bundle=await build({absWorkingDir:dir,entryPoints:['shared-files.mjs'],write:false,
  bundle:true,format:'esm',platform:'browser',target:'es2022',minify:true});
const script=bundle.outputFiles[0].contents,wasm=readFileSync('build/mdbase.wasm');
const origin='https://local-attachments.invalid';
const browser=await chromium.connectOverCDP(process.env.CDP);
const context=await browser.newContext({serviceWorkers:'block'});
const external=[],errors=[];
try{
  await context.route('**/*',route=>{
    const url=route.request().url();
    if(url===origin+'/')return route.fulfill({contentType:'text/html',
      body:'<!doctype html><title>Attachment exchange</title><p>Testing local storage</p>'});
    if(url===origin+'/exchange.mjs')return route.fulfill({body:Buffer.from(script),contentType:'text/javascript'});
    if(url===origin+'/engine.wasm')return route.fulfill({body:wasm,contentType:'application/wasm'});
    if(url===origin+'/favicon.ico')return route.fulfill({status:204});
    external.push(url.slice(0,100));
    return route.abort();
  });
  let keys;
  const steps=['queue','send','interrupted','resume','offline','change','return','history'];
  const seq=[0,1,1,1,1,3,3,3];
  for(const [i,action] of steps.entries()){
    const page=await context.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/');
    const result=await page.evaluate(async ({keys,action})=>{
      const {phase,ids}=await import('/exchange.mjs');
      keys??=ids();
      const engine=await WebAssembly.compileStreaming(fetch('/engine.wasm'));
      const stats=await phase(engine,keys,action);
      return {keys,stats};
    },{keys,action});
    keys??=result.keys;
    assert.deepEqual(result.stats,{action,seq:seq[i],pending:Number(i===0)});
    await page.close();
    console.log('ok',action,'head',seq[i]);
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(external,[]);
  console.log('ok eight independent pages, no page errors or external requests');
}finally{
  await context.close();await browser.close();
}
