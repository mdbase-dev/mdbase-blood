import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import assert from 'node:assert/strict';

// Both offline apps must be self-contained, including fonts and lazy UI.
export function offlinePage(result,expected,title,wasmPath,file){
  const scripts=result.output.filter(x=>x.type==='chunk');
  const styles=result.output.filter(x=>x.fileName.endsWith('.css'));
  assert.deepEqual([scripts.length,styles.length,result.output.length],[1,1,2],result.output.map(x=>x.fileName).join(', '));
  const chunk=scripts[0];
  // Rolldown can retain a self-edge in the graph for inlined imports.
  assert.deepEqual(chunk.imports,[]);
  for(const path of chunk.dynamicImports){
    assert.equal(path,chunk.fileName);
    assert.ok(!chunk.code.includes(path.split('/').at(-1)),'A chunk still imports itself by URL');
  }
  const modules=Object.keys(chunk.modules);
  for(const path of [...expected,'lib/sdk.mjs','lib/engine.mjs']){
    assert.ok(modules.some(id=>id.endsWith('/'+path)),path+' was not bundled');
  }
  assert.ok(!modules.some(id=>/editor-fixture|ui-fixture|\/sdk\/dist\/testing\//.test(id)));
  const css=styles[0].source.toString();
  assert.ok(!/url\(\s*['"]?(?:https?:|\/)/i.test(css),'An external style dependency is present');
  const code=chunk.code.replace(/<\/script/gi,'<\\/script');
  const wasm=readFileSync(wasmPath);
  assert.equal(WebAssembly.Module.imports(new WebAssembly.Module(wasm)).length,0);
  const html=`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; connect-src data: blob:; style-src 'unsafe-inline' data:; font-src data: blob:; img-src data: blob:; media-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>${title} · Blood</title>
<style>${css.replace(/<\/style/gi,'<\\/style')}</style></head><body>
<div id="root"><main class="blood-loading">Opening your local collection…</main></div>
<script id="blood-wasm" type="application/wasm">${wasm.toString('base64')}</script>
<script type="module">${code}</script></body></html>`;
  writeFileSync(file+'.part',html,{mode:0o600});
  renameSync(file+'.part',file);
  console.log(title+' with Blood Wasm in '+file+' ('+Buffer.byteLength(html)+' bytes)');
}
