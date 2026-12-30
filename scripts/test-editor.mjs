// Local-only end-to-end test. Use a new incognito context on a disposable
// Chrome desktop. No access to any existing notes, accounts or SDK fixture.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {loadEngine} from 'mdbase-blood/node';
import {Replica,ReplicaLog} from '../lib/replica.mjs';
import {openBackup,packBackup} from 'mdbase-blood/backup';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||'playwright');
const {unzipSync,strFromU8}=createRequire(new URL('../.reference/editor/package.json',import.meta.url))('fflate');
const url=process.env.EDITOR_URL||'file:///config/work/editor.html';
if(!url.startsWith('file:///')||!process.env.CDP||process.env.EDITOR_TEST_DISPOSABLE!=='1')
  throw Error('Use CDP and EDITOR_TEST_DISPOSABLE=1 on a test desktop');
const root='build/browser-tests/editor/';
mkdirSync(root,{recursive:true});
const browser=await chromium.connectOverCDP(process.env.CDP);
const context=await browser.newContext({viewport:{width:1440,height:940},acceptDownloads:true});
const page=await context.newPage();
const errors=[],requests=[];
let count=0;
function check(name,test){
  assert.ok(test,name);
  console.log('ok',++count,name);
}
context.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url().slice(0,164));});
page.on('pageerror',e=>{errors.push(e.message);console.error('uncaught',e.stack?.slice(0,360));});
page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,200));});
page.on('dialog',async d=>{errors.push(d.message());await d.dismiss();});
page.setDefaultTimeout(11600);
const snap=async name=>page.screenshot({path:root+name+'.png',timeout:24000,fullPage:true});
const button=name=>page.getByRole('button',{name});
const textBox=name=>page.getByRole('textbox',{name});
const option=name=>page.getByRole('option',{name});
const menu=page.locator('[data-blood-library]');
const panel=page.locator('dialog.blood-library');
const nameField=textBox('Collection name');
const body=textBox('Note body'),title=textBox('Note title');
const open=async()=>{
  if(!await menu.isVisible()){
    if(await button('Show collections sidebar').isVisible())await button('Show collections sidebar').click();
    else await page.locator('button.mobile-collections:visible').first().click();
  }
  await menu.click();
  await panel.locator('button[aria-current]').waitFor();
};
const dismiss=async()=>button('Close local collections').click();
const active=async name=>{
  await page.waitForFunction(name=>document.title===name+' · mdbase Editor',name);
  await panel.waitFor({state:'hidden'});
};
async function download(label,file){
  const [item]=await Promise.all([page.waitForEvent('download'),button(label).click()]);
  assert.equal(item.suggestedFilename(),file);
  const path=await item.path();
  const data=process.env.DESK?execFileSync('desk',['exec',process.env.DESK,'--','cat',path],
    {timeout:46000,maxBuffer:64*1024*1024}):readFileSync(path);
  await item.delete();
  return data;
}
const seed='Lerderderg survey';
const original=seed+'.md';
const first='First changes saved by the local editor.';
const readBody=phrase=>page.waitForFunction(phrase=>document.querySelector('[aria-label="Note body"]')?.textContent.includes(phrase),phrase);
async function append(text){
  await body.click();
  await body.press('Control+End');
  await body.press('Enter');
  await page.keyboard.insertText(text);
  await readBody(text);
}
const loadLog=async (name,source)=>{
  await button(/^Open log or backup$/).click();
  await page.getByLabel('Choose Blood log').setInputFiles({name:'copy.blood.json',mimeType:'application/json',buffer:Buffer.from(source)});
  await nameField.fill(name);
  await button('Import copy').click();
};
const zip=async name=>unzipSync(await download(/Download Markdown folder/,name+'.zip'));
const log=async name=>(await download(/Download Blood log/,name+'.blood.json')).toString('utf8');
try{
  await page.goto(url,{timeout:30000});
  await page.bringToFront();
  await body.waitFor();
  await active('Field notes');
  check('app and real Wasm opened from disk',await title.inputValue()===seed);
  check('record inventory and task type',await option(/.+/).count()===7&&await option(/Check permits.*Task/).count()===1);
  check('linked note and reverse lookup',await page.getByRole('link',{name:'Book a car'}).isVisible()&&
    await button(/The lower crossing Observations/).isVisible());
  await snap('field-notes');
  await append(first);
  // Deliberately do this before the normal debounce has elapsed.
  await open();
  const exported=await zip('Field notes');
  check('save barrier included latest CodeMirror edit',strFromU8(exported[original]).includes(first));
  for(const path of ['mdbase.yaml','_types/task.md','Tasks/Print maps.md']){
    check(path+' unchanged',readFileSync('examples/tasks/'+path).equals(Buffer.from(exported[path])));
  }
  const history=await log('Field notes');
  const engine=await loadEngine('native');
  const record=ReplicaLog.restore(engine,history);
  const confirmed=record.view().confirmed;
  check('native Blood replay from a real browser download',record.head.seq>0&&confirmed.files[original]===strFromU8(exported[original]));
  await dismiss();
  await page.reload();
  await readBody(first);
  check('reload kept the confirmed note',await title.inputValue()===seed);
  await open();
  await snap('collections');
  check('reopened history agrees with native',history===await log('Field notes'));
  const info=JSON.parse(history);
  const next=new Replica(engine,{collection:info.collection,device:'terminal',initial:info.initial});
  await next.sync(record);
  const key=Object.keys(confirmed.ids).find(id=>confirmed.ids[id]===original);
  const edited='Saved from a native device.';
  assert.equal(next.submit('note-edit',{op:'update',id:key,body:first+'\n\n'+edited+'\n'}).state,'pending');
  await next.sync(record);
  const wire=record.serialize();
  await loadLog('Damaged',wire.replace(edited,'Hidden change'));
  await panel.getByRole('alert').waitFor();
  check('a tampered log is refused',!await button(/^Damaged /).count()&&(await page.title()).startsWith('Field notes'));
  await button(/^Back$/).click();
  await loadLog('From terminal',wire);
  await active('From terminal');
  await option(/Lerderderg survey/).click();
  await readBody(edited);
  check('replayed native change in the browser',await body.isVisible());
  await open();
  check('all history bytes agree after replay',await log('From terminal')===wire);
  await button(/^New collection$/).click();
  await nameField.fill('New observations');
  await button(/^Create$/).click();
  await active('New observations');
  const create=button('Create the first note');
  await create.waitFor();
  check('new empty collection',await page.getByText('This collection is empty.').isVisible());
  await create.click();
  await title.fill('Temperature');
  await append('The surface temperature was 14 degrees.');
  await open();
  const empty=await zip('New observations');
  check('new note survived export',Object.values(empty).some(data=>strFromU8(data).includes('14 degrees')));
  await button(/^Field notes /).click();
  await active('Field notes');
  await option(/Lerderderg survey/).click();await readBody(first);
  check('original collection did not inherit native changes',!(await body.textContent()).includes(edited));
  await open();
  await button(/Apply updates/).click();
  const updateInput=page.getByLabel('Choose Blood log or backup');
  await updateInput.setInputFiles({name:'native.blood.json',mimeType:'application/json',buffer:Buffer.from(wire)});
  await button(/^Review changes$/).click();
  await panel.getByText(/1 affected path/).waitFor();
  await snap('review');
  check('review reports the changed note before applying',await panel.locator('li').filter({hasText:original}).isVisible());
  await button(/^Apply changes$/).click();
  await panel.waitFor({state:'hidden'});
  await readBody(edited);
  check('live Editor picked up a terminal edit in place',await title.inputValue()===seed);
  await open();
  check('the updated collection has the exact terminal history',await log('Field notes')===wire);
  await button(/Apply updates/).click();
  await updateInput.setInputFiles({name:'older.blood.json',mimeType:'application/json',buffer:Buffer.from(history)});
  await button(/^Review changes$/).click();
  await panel.getByRole('alert').waitFor();
  check('review refused a rollback',await panel.getByText(/older or has different changes/).isVisible());
  await dismiss();
  if(process.env.EDITOR_FOLDER){
    await open();
    await button(/^Import folder$/).click();
    const session=await context.newCDPSession(page);
    const {root:dom}=await session.send('DOM.getDocument');
    const {nodeId}=await session.send('DOM.querySelector',{nodeId:dom.nodeId,selector:'dialog input[webkitdirectory]'});
    await session.send('DOM.setFileInputFiles',{nodeId,files:[process.env.EDITOR_FOLDER]});
    await session.detach();
    await panel.getByText(/3 files/).waitFor();
    await snap('import');
    await nameField.fill('Copied');
    await button('Import copy').click();
    await active('Copied');
    await readBody('Field one');
    check('real folder imported with hidden file excluded',await title.inputValue()==='point'&&await page.getByText('1 note · 1 file').isVisible());
    await append('Edited the copy.');
    await open();
    const browserZip=await download(/Download Markdown folder/,'Copied.zip');
    const copied=unzipSync(browserZip);
    assert.deepEqual(Object.keys(copied).sort(),['Tests/point.md','files/data.bin','mdbase.yaml']);
    check('copied source kept editable',strFromU8(copied['Tests/point.md']).includes('Edited the copy.'));
    check('the raw title survived a file-name display',strFromU8(copied['Tests/point.md']).includes('title: Point one'));
    check('attachment bytes survived round trip',Buffer.from(copied['files/data.bin']).equals(Buffer.from([0,10,255,117,0])));
    const downloaded=await download(/Download full backup/,'Copied.blood');
    const backup=await openBackup(engine,downloaded);
    const [file]=backup.attachments;
    check('native Blood replayed the backup with original bytes',backup.bytes===5&&
      Buffer.from(backup.get(file.revision)).equals(Buffer.from(copied['files/data.bin'])));
    const cli=(...args)=>execFileSync('build/mdbase',['backup',...args],{input:downloaded,maxBuffer:128*1024*1024});
    const info=JSON.parse(cli('inspect','-'));
    check('standalone Blood reads the exact history',cli('log','-').toString()===backup.archive);
    check('Wasm and native Blood produce byte-identical ZIP files',browserZip.equals(cli('zip','-')));
    const {id,revision}=info.paths['Tests/point.md'];
    writeFileSync(root+'native-edit.json',JSON.stringify({op:'update',id,if_revision:revision,
      body:'Terminal and attachments together.'}));
    const transfer=cli('edit','-','with-files',root+'native-edit.json');
    const reread=await openBackup(engine,transfer);
    check('the browser SDK can repack a standalone CLI change exactly',
      reread.head.seq===info.head.seq+1&&transfer.equals(await packBackup(engine,reread.archive,reread)));
    await button(/^Open log or backup$/).click();
    await updateInput.setInputFiles({name:'terminal.blood',mimeType:'application/octet-stream',buffer:Buffer.from(transfer)});
    await nameField.fill('Full restore');
    await button('Import copy').click();
    await active('Full restore');
    await readBody('Terminal and attachments together.');
    await open();
    const back=await download(/Download full backup/,'Full restore.blood');
    check('the full backup survived native and browser transfer byte for byte',Buffer.from(transfer).equals(back));
    const restore=await zip('Full restore');
    check('restored note and attachment read back together',Buffer.from(restore['files/data.bin']).equals(Buffer.from(copied['files/data.bin']))&&
      strFromU8(restore['Tests/point.md']).includes('Terminal and attachments together.'));
    await dismiss();
  }
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await page.locator('body').getByText(/notes? ·/).first().waitFor({state:'attached'});
  if(!await page.locator('button.mobile-collections:visible').count()){
    await page.locator('button.mobile-back:visible').first().click();
  }
  await open();
  await snap('mobile');
  check('phone-sized collection menu fits',await panel.evaluate(el=>{
    const b=el.getBoundingClientRect();
    return b.left>=0&&b.right<=innerWidth&&el.scrollWidth<=el.clientWidth+1;
  }));
  await dismiss();
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
  check('no uncaught errors or HTTP requests',true);
} catch(error) {
  await snap('failure').catch(()=>{});
  console.error('Page:',(await page.locator('body').innerText()).slice(-587));
  console.error('Errors:',errors.slice(-5),'Requests:',requests.slice(-3));
  throw error;
} finally {
  await context.close();
  await browser.close();
}
