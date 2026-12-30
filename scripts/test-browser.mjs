// Optional integration check. Attach to a disposable Chrome desktop with
// the example copied to its filesystem. Never launch a browser or a server.
import {createRequire} from 'node:module';
import {strict as assert} from 'node:assert';
import {mkdirSync} from 'node:fs';
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const url = process.env.PLAYGROUND_URL || 'file:///config/work/playground.html';
if(!url.startsWith('file:///') || !process.env.CDP) throw new Error('Expected CDP and a local file URL');
const browser = await chromium.connectOverCDP(process.env.CDP);
const page = await browser.contexts()[0].newPage();
const errors = [];
const requests = [];
const screenshots = 'build/browser-tests/';
mkdirSync(screenshots,{recursive:true});
page.on('pageerror',e=>errors.push(e.message));
page.on('console',e=>{ if(e.type()==='error') errors.push(e.text()); });
page.on('request',req=>{ if(/^https?:/.test(req.url())) requests.push(req.url()); });
page.on('dialog',async d=>{
  if(d.type()==='confirm' && d.message().startsWith('Replace this in-memory copy?')) await d.accept();
  else { errors.push(d.message()); await d.dismiss(); }
});
page.setDefaultTimeout(9000);
const locator = sel=>page.locator(sel);
const idle = ()=>page.waitForFunction(()=>!document.body.hasAttribute('aria-busy'));
const click = async sel=>{await locator(sel).first().click(); await idle();};
const row = async name=>{
  await page.getByRole('button',{name,exact:true}).click();
  await idle();
};
const txt = sel=>locator(sel).textContent();
const read = ()=>locator('#doc').inputValue();
const fill = (sel,str)=>locator(sel).fill(str);
const snap = name=>page.screenshot({path:screenshots+name+'.png',timeout:18000});
const check = (name,ok)=>{assert.ok(ok,name);console.log('ok',name);};
try {
  await page.setViewportSize({width:1440,height:900});
  await page.goto(url);
  await page.bringToFront();
  await locator('#main:not([inert])').waitFor();
  check('initial result count',await txt('#count')==='10 notes');
  check('initial note',await txt('#filename')==='Print maps.md');
  await snap('collection');
  await click('#validate');
  check('validation',(await txt('#content')).includes('13 records checked. 0 invalid.'));
  await click('#cancel');
  await row('Check permits');
  check('source omits read default',!(await read()).includes('priority:'));
  await click('#properties');
  check('derived property',(await txt('#details')).includes('3Derived'));
  await snap('properties');
  await row('Print maps');
  const saved=await read();
  await click('#more');
  await click('button:has-text("Merge another edit")');
  await click('#merge-example');
  await snap('merge-sources');
  await click('#actions .solid');
  check('shows both unresolved edits',await locator('.merge-conflict').count()===2 && await locator('#actions .solid').isDisabled());
  await click('input[name="choice-0"][value="incoming"]');
  await click('input[name="choice-1"][value="current"]');
  await snap('merge-choices');
  await click('#actions .solid');
  const draft=await txt('.merge-result');
  check('merge keeps both tag additions',draft.includes('priority: 2')&&draft.includes('fieldwork, prep, navigation')&&draft.includes('new contour lines'));
  await snap('merge-result');
  await click('#actions button:has-text("Back")');
  check('back retains choices',await locator('.merge-side input:checked').count()===2);
  await click('#actions .solid');
  const seen=await txt('.merge-result');
  await click('#actions .solid');
  check('applies the exact reviewed draft',await read()===seen);
  await click('#undo');
  await row('Print maps');
  assert.equal(await read(),saved);
  await click('#more');
  await click('button:has-text("Merge another edit")');
  const uploaded=saved.replace('priority: 1','priority: 4').replace(/\n/g,'\r\n');
  await locator('[aria-label="Open incoming file"]').setInputFiles({name:'incoming.md',mimeType:'text/markdown',buffer:Buffer.from(uploaded)});
  await page.waitForFunction(()=>document.getElementById('merge-incoming').value.includes('priority: 4'));
  await idle();
  await click('#actions .solid');
  check('merge imports a separate file',(await txt('.merge-result')).includes('priority: 4'));
  await click('#cancel');
  assert.equal(await read(),saved);
  await fill('#doc',saved+'Unfinished change');
  await click('#more');
  await click('button:has-text("Merge another edit")');
  assert.equal(await locator('#merge-incoming').inputValue(),saved+'Unfinished change');
  await click('#cancel');
  check('cancel preserves unsaved work',await read()===saved+'Unfinished change');
  await click('#discard');
  await fill('#doc',saved.replace('priority: 1','priority: 7'));
  await click('#save');
  check('invalid input stays editable',await locator('#save-error').isVisible() && (await read()).includes('priority: 7'));
  await click('#discard');
  assert.equal(await read(),saved);
  await fill('#doc',saved.replace('status: open','status: done'));
  await click('#save');
  check('filter follows mutation',(await txt('#count'))==='9 notes');
  await click('#undo');
  check('undo restores membership',(await txt('#count'))==='10 notes');
  await row('Print maps');
  assert.equal(await read(),saved);
  await click('#redo');
  assert.equal(await txt('#count'),'9 notes');
  await click('#undo');
  await row('Print maps');
  await click('#more');
  await click('button:has-text("Rename note")');
  await fill('#answer','Tasks/Survey maps.md');
  await click('button:has-text("Preview rename")');
  check('rename preview includes incoming links',(await txt('#content')).includes('Survey maps#Survey route|the route'));
  await snap('rename');
  await click('button:has-text("Apply rename")');
  await row('Check permits');
  check('incoming anchor and alias preserved',(await read()).includes('[[Survey maps#Survey route|the route]]'));
  await click('#undo');
  await row('Check permits');
  assert.ok((await read()).includes('[[Print maps#Survey route|the route]]'));
  await click('#new');
  await fill('#answer','Tasks/Sample.md');
  await click('button:has-text("Create note")');
  check('create typed note',await txt('#filename')==='Sample.md');
  await click('#more');
  await click('#content .danger');
  await click('#actions .danger');
  check('delete typed note',await txt('#count')==='10 notes');
  await fill('#where','status ==');
  await click('#run');
  check('CEL syntax error',await locator('#query-error').isVisible());
  await fill('#where','priority <= 2');
  await click('#run');
  check('custom filter',await txt('#count')==='6 notes');
  await click('#fields');
  await fill('#answer','title, raw.priority, file.folder');
  await click('#actions .solid');
  assert.equal(await locator('#heading th').count(),3);
  await click('#heading button');
  await click('#heading button');
  assert.equal(await locator('#heading th').first().getAttribute('aria-sort'),'descending');
  const requested = page.waitForEvent('download');
  await click('#export');
  const download=await requested;
  check('offline snapshot download',download.suggestedFilename()==='mdbase-survey.json');
  await click('#import');
  await click('#content button:has-text("Project hours")');
  check('original TaskNotes view',(await txt('#rows')).includes('Confirm venue') && await locator('#view').isVisible());
  await snap('bases');
  await locator('#view').selectOption('0');
  await idle();
  check('Bases formula',(await txt('#rows')).includes('120'));
  await click('#source');
  assert.equal(await txt('#filename'),'Estimates.base');
  await click('#import');
  await click('#content button:has-text("10,000 observations")');
  check('large collection',await txt('#count')==='1–50 of 7,500');
  await click('#next');
  assert.equal(await txt('#count'),'51–100 of 7,500');
  await click('#back');
  if(process.env.PLAYGROUND_FOLDER) {
    // Use only a disposable, known fixture on the dedicated browser machine.
    await click('#import');
    const session=await page.context().newCDPSession(page);
    const {root}=await session.send('DOM.getDocument');
    const {nodeId}=await session.send('DOM.querySelector',{nodeId:root.nodeId,selector:'#folder'});
    await session.send('DOM.setFileInputFiles',{nodeId,files:[process.env.PLAYGROUND_FOLDER]});
    await page.waitForFunction(()=>document.getElementById('filename').textContent==='point.md');
    await idle();
    await session.detach();
    check('folder import',await txt('#count')==='1 note');
    await page.evaluate(()=>{
      const create=URL.createObjectURL.bind(URL);
      URL.createObjectURL=blob=>{ window.checkBlob=blob; return create(blob); };
    });
    await click('#export');
    const snapshot=await page.evaluate(async()=>JSON.parse(await window.checkBlob.text()));
    assert.deepEqual(Object.keys(snapshot).sort(),['Tests/point.md','mdbase.yaml']);
    assert.equal(snapshot['Tests/point.md'],await read());
    console.log('ok the exported blob contains exactly the loaded text files');
  }
  await click('#import');
  const path='🌱 sample.md';
  const body='---\ntitle: "<b>User text</b>"\n---\n<script>window.bad=1</script>🦋\n';
  await locator('#json').setInputFiles({name:'notes.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({[path]:body}))});
  await page.waitForFunction(()=>document.getElementById('filename').textContent==='🌱 sample.md');
  await idle();
  assert.equal(await read(),body);
  assert.equal(await locator('#highlight script,#rows b').count(),0);
  check('text import and rendering',!(await page.evaluate(()=>window.bad)));
  await checkStorage(path,body);
  await click('#import');
  await click('#content button:has-text("Field survey")');
  for(const width of [390,320]) {
    await page.setViewportSize({width,height:width===390?844:620});
    check('phone list width '+width,await page.evaluate(()=>{
      const table = document.querySelector('#list');
      return document.body.scrollWidth<=innerWidth && table.scrollWidth<=table.clientWidth+1;
    }));
    await snap('phone-'+width);
    await row('Check permits');
    check('phone editor '+width,await locator('#doc').isVisible());
    await snap('phone-editor-'+width);
    await click('#return');
    await row('Print maps');
    await click('#more');
    await click('button:has-text("Merge another edit")');
    await click('#merge-example');
    await click('#actions .solid');
    check('phone merge fits '+width,await page.evaluate(()=>{
      const modal=document.getElementById('modal');
      return modal.scrollWidth<=modal.clientWidth+1 && modal.getBoundingClientRect().width<=innerWidth;
    }));
    await click('input[name="choice-0"][value="incoming"]');
    await click('input[name="choice-1"][value="current"]');
    check('merge controls visible '+width,await page.evaluate(()=>{
      const buttons=document.getElementById('actions').getBoundingClientRect();
      const modal=document.getElementById('modal').getBoundingClientRect();
      return buttons.bottom<=modal.bottom && buttons.top>=modal.top;
    }));
    await snap('phone-merge-'+width);
    await click('#actions .solid');
    check('phone merge previews '+width,(await txt('.merge-result')).includes('priority: 2'));
    await click('#cancel');
    await click('#return');
  }
  assert.deepEqual(requests,[]);
  assert.deepEqual(errors,[]);
  console.log('ok no browser errors or HTTP requests');
} catch(e) {
  await snap('failure').catch(()=>{});
  console.error('Page',await page.evaluate(()=>document.body.innerText.slice(0,1400)).catch(()=>''),errors,requests);
  throw e;
} finally {
  await page.close();
  await browser.close();
}

// Reopen in a separate tab. Inject one exception at the metadata put,
// after a file write has been requested in the same real IDB transaction.
// The primary page is the unmodified offline artifact throughout.
async function checkStorage(path,body) {
  const name='Notes 🦋 '+crypto.randomUUID();
  const other=await page.context().newPage();
  other.setDefaultTimeout(9000);
  other.on('pageerror',e=>errors.push(e.message));
  other.on('console',e=>{if(e.type()==='error')errors.push(e.text());});
  other.on('request',req=>{if(/^https?:/.test(req.url()))requests.push(req.url());});
  const version=()=>txt('#storage');
  const copies=async p=>{
    await p.locator('#browser').click();
    await p.waitForFunction(()=>!document.body.hasAttribute('aria-busy'));
    const reason=await p.locator('#dialog-error').textContent();
    if(reason)throw Error(reason);
  };
  const pick=async (p,label)=>{
    await copies(p);
    await p.locator('.saved-row .option').filter({hasText:label}).click();
    await p.waitForFunction(()=>!document.body.hasAttribute('aria-busy'));
    assert.equal(await p.locator('#name').textContent(),label);
    assert.equal(await p.locator('#filename').textContent(),path);
    assert.equal(await p.locator('#storage').textContent(),'Saved locally');
  };
  async function edit(p,text) {
    await p.fill('#doc',text);
    await p.click('#save');
    await p.waitForFunction(()=>!document.body.hasAttribute('aria-busy'));
    return p.locator('#save-error').textContent();
  }
  async function saveAs(label) {
    await copies(page);
    await click('#content > button.option');
    await fill('#answer',label);
    await click('#actions .solid');
  }
  async function remove(label) {
    await copies(page);
    await page.locator('.saved-row').filter({hasText:label}).locator('.danger').click();
    await click('#actions .danger');
  }
  try {
    await saveAs(name);
    check('opt-in storage keeps source text',await version()==='Saved locally' && await read()===body);
    await saveAs(name);
    check('no duplicate browser overwrite',(await txt('#dialog-error')).includes('another name'));
    await click('#cancel');
    await other.addInitScript(()=>{
      window.Blob=class Blob extends window.Blob {
        constructor(parts,opts) {
          if(opts?.type==='text/javascript')parts=[`
            (() => {
              const put=IDBObjectStore.prototype.put;
              let interrupt=false;
              IDBObjectStore.prototype.put=function(row,...args){
                if(this.name==='files' && row?.text?.endsWith('simulate failure'))interrupt=true;
                const result=put.call(this,row,...args);
                if(this.name==='collections' && interrupt){
                  interrupt=false;
                  throw new DOMException('Injected transaction failure','QuotaExceededError');
                }
                return result;
              };
            })();
          `,...parts];
          super(parts,opts);
        }
      };
    });
    await other.goto(url);
    await other.locator('#main:not([inert])').waitFor();
    await pick(other,name);
    const aborted=body+'simulate failure';
    check('abort after file and head puts',(await edit(other,aborted)).includes('Injected transaction failure'));
    assert.equal(await other.inputValue('#doc'),aborted);
    await other.click('#discard');
    assert.equal(await other.inputValue('#doc'),body);
    await page.reload();
    await locator('#main:not([inert])').waitFor();
    check('reload starts in memory',await version()==='In memory');
    await pick(page,name);
    check('aborted transaction left no partial writes',await read()===body);
    const written=body+'from main tab\n';
    const stale=body+'alternative\n';
    assert.equal(await edit(page,written),'');
    await click('#undo');
    assert.equal(await read(),body);
    await click('#redo');
    assert.equal(await read(),written);
    check('stale tab retains its draft',(await edit(other,stale)).includes('Another tab') && await other.inputValue('#doc')===stale);
    await other.click('#discard');
    await pick(other,name);
    check('committed undo and redo survive reopen',await other.inputValue('#doc')===written);
    await page.bringToFront();
    await copies(page);
    await snap('browser-copies');
    await page.setViewportSize({width:320,height:640});
    check('saved collections fit on phone',await page.evaluate(()=>{
      const modal=document.getElementById('modal');
      return modal.scrollWidth<=modal.clientWidth+1 && modal.getBoundingClientRect().width<=innerWidth;
    }));
    await snap('browser-copies-phone');
    await click('#cancel');
    await page.setViewportSize({width:1440,height:900});
    // Delete the current copy. A new copy may reuse its name but must
    // not accept a write from the old generation even at the same version.
    const replacement=name+' v2';
    await saveAs(replacement);
    await pick(other,replacement);
    await remove(replacement);
    check('removing active copy keeps working bytes',await version()==='In memory' && await read()===written);
    await saveAs(replacement);
    check('a reused name rejects the old generation',(await edit(other,stale)).includes('Another tab'));
    await other.click('#discard');
    await pick(other,replacement);
    assert.equal(await other.inputValue('#doc'),written);
    await remove(replacement);
    await remove(name);
    await copies(page);
    check('test copies removed',await locator('.saved-row').filter({hasText:name}).count()===0);
    await click('#cancel');
  } finally {
    await other.close();
    await page.bringToFront();
  }
}
