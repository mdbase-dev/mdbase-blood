// One downloaded file. Exercise the application UIs and read their actual
// backup in an independent CLI. No Javascript access to an app's store.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {loadEngine} from 'mdbase-blood/node';
import {openBackup} from 'mdbase-blood/backup';
import {ReplicaLog} from 'mdbase-blood/replica';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||'playwright');
const url=process.env.WORKSPACE_URL||'file:///config/work/workspace.html';
if(!url.startsWith('file:///')||!process.env.CDP||process.env.TASKNOTES_TEST_DISPOSABLE!=='1')
  throw Error('Use CDP and TASKNOTES_TEST_DISPOSABLE=1 on a test desktop');
const root='build/browser-tests/tasks/';
mkdirSync(root,{recursive:true});
const browser=await chromium.connectOverCDP(process.env.CDP);
const context=await browser.newContext({viewport:{width:1350,height:866},acceptDownloads:true});
const page=await context.newPage();
const errors=[],requests=[];
context.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url().slice(0,130));});
page.on('pageerror',e=>errors.push(e.message));
page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,280));});
page.on('dialog',async d=>{errors.push(d.message());await d.dismiss();});
page.setDefaultTimeout(23000);
let count=0;
function check(name,ok=true){assert.ok(ok,name);console.log('ok',++count,name);}
const shot=async id=>page.screenshot({path:root+id+'.png'});
const by=(role,name)=>page.getByRole(role,{name,exact:typeof name==='string'});
const button=name=>by('button',name),input=name=>by('textbox',name);
const menu=()=>button(/^Local collections,/).first().click();
const dialog=page.locator('dialog.blood-library');
const dismiss=()=>button('Close local collections').click();
const name='Collect river sample',body='Edited by the naturalist.';
const bytes=Buffer.from('site,reading\nBend,33\nCreek,19\n');
const first='Print maps for the walk';
const visible=locator=>locator.waitFor({state:'visible'});
const hidden=locator=>locator.waitFor({state:'hidden'});
async function download(label,file){
  const [item]=await Promise.all([page.waitForEvent('download'),button(label).click()]);
  assert.equal(item.suggestedFilename(),file);
  const path=await item.path();
  const data=process.env.DESK?execFileSync('desk',['exec',process.env.DESK,'--','cat',path],
    {timeout:46000,maxBuffer:64*1024*1024}):readFileSync(path);
  await item.delete();
  return data;
}
async function verifyBody(text){
  await visible(input('Notes'));
  await page.waitForFunction(text=>Array.from(document.querySelectorAll('[contenteditable=true]')).some(
    el=>el.textContent.includes(text)),text);
  assert.ok((await input('Notes').innerText()).includes(text));
}
async function workspace(){
  await page.goto(url,{timeout:45000});
  await page.bringToFront();
  await visible(button(first));
  check('TaskNotes read five tasks through the real saved view',await button(/^Complete /).count()===5);
  await shot('fieldwork');
  await button('Views').click();
  await visible(button('Remove Fieldwork from navigation'));
  check('saved view management works from disk',page.url().includes('#/views'));
  await page.goBack();
  await visible(input('New task title'));
  await input('New task title').fill('Draft for the crossing');
  await menu();
  await button(/^Open in Editor/).click();
  await visible(dialog.getByRole('alert'));
  check('a pending task draft blocks transfer',await dialog.isVisible()&&
    (await input('New task title').inputValue())==='Draft for the crossing');
  await dismiss();
  await input('New task title').fill(name);
  await input('New task title').press('Enter');
  await visible(button(name));
  await page.reload();
  await visible(button(name));
  check('sixth task survived a browser reload',await button(/^Complete /).count()===6);
  await button(name).click();
  await visible(button('Attach file'));
  await page.getByLabel('Attach file',{exact:true}).setInputFiles({name:'Gauge samples.csv',mimeType:'text/csv',buffer:bytes});
  await visible(button('Download Gauge-samples.csv'));
  await page.reload();
  await visible(button('Download Gauge-samples.csv'));
  check('a file uploaded in TaskNotes survived a reload',(await download('Download Gauge-samples.csv','Gauge-samples.csv')).equals(bytes));
  await button('Close task details').click();
  await menu();
  await button(/^Open in Editor/).click();
  await by('option',/^Collect river sample .*tasks Task/).click();
  await visible(by('tabpanel',name));
  check('Editor found the task and its existing type',await input('Note title').inputValue()===name);
  await input('Note body').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(body);
  await menu();
  await button(/^Open in TaskNotes/).click();
  await button(name).click();
  await verifyBody(body);
  check('the handoff flushed the latest Editor text into TaskNotes');
  await shot('task-detail');
  await page.setViewportSize({width:390,height:844});
  await verifyBody(body);
  check('the edited task fits the phone screen',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await shot('phone-task');
  await page.goBack();
  await button('More').click();
  await by('menuitem','mdbase apps').click();
  await visible(dialog);
  check('mobile app menu opens the local library',await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await shot('phone-library');
  const full=await download(/^Download full backup/,'Fieldwork.blood');
  const engine=await loadEngine('native');
  const backup=await openBackup(engine,full);
  assert.equal(backup.attachments.length,1);
  check('native replay recovered the CSV bytes',Buffer.from(backup.get(backup.attachments[0].revision)).equals(bytes));
  const view=ReplicaLog.restore(engine,backup.archive).view().confirmed;
  const taskPath=Object.keys(view.files).find(path=>path.startsWith('tasks/')&&view.files[path].includes(body));
  check('Markdown has both sets of changes',taskPath&&view.files[taskPath].includes(name)&&view.files[taskPath].includes('Gauge-samples.csv'));
  check('the saved Bases file and installed type survived',!!view.files['Views/Fieldwork.base']&&!!view.files['_types/task.md']);
  const cli=(...args)=>execFileSync('build/mdbase',['backup',...args],{input:full,maxBuffer:64*1024*1024});
  const {id,revision}=JSON.parse(cli('inspect','-')).paths[taskPath];
  const downstream='The downstream station is accessible again.';
  writeFileSync(root+'remote-task.json',JSON.stringify({op:'update',id,if_revision:revision,body:downstream}));
  const next=cli('edit','-','another-device',root+'remote-task.json');
  check('native client extended the same chain',(await openBackup(engine,next)).head.seq===backup.head.seq+1);
  await button(/^Apply updates/).click();
  await page.getByLabel('Choose Blood log or backup').setInputFiles({name:'Newer.blood',mimeType:'application/octet-stream',buffer:next});
  await button('Review changes').click();
  await button('Apply changes').click();
  await hidden(dialog);
  await page.setViewportSize({width:1350,height:866});
  await button(name).click();
  await verifyBody(downstream);
  check('native edit appeared in the open collection without reimporting');
  await visible(button('Download Gauge-samples.csv'));
  await button('Close task details').click();
  await menu();
  check('both apps and the CLI agree byte for byte',(await download(/^Download full backup/,'Fieldwork.blood')).equals(next));
  await button('New collection').click();
  await input('Collection name').fill('A blank book');
  await button('Create').click();
  await visible(button('Local collections, A blank book'));
  await visible(button('New task'));
  check('a fresh collection has no sample tasks',await button(/^Complete /).count()===0);
  await menu();
  await dialog.getByRole('button',{name:/^Fieldwork /}).click();
  await visible(button(name));
  check('switching back retained the original task');
  await menu();
  await button(/^Open in Editor/).click();
  await visible(by('option',/^Collect river sample .*tasks Task/));
  await menu();
  await button('New collection').click();
  await input('Collection name').fill('Survey');
  await button('Create').click();
  await visible(button('Create the first note'));
  await menu();
  await button(/^Open in TaskNotes/).click();
  await visible(button('Apply reviewed packs'));
  check('Editor collection shows each requested installation before writing',
    await page.getByRole('listitem').count()===5);
  await shot('review');
  await button('Apply reviewed packs').click();
  await visible(button('Local collections, Survey'));
  await button('New task').click();
  const capture=by('dialog','New task').getByRole('textbox',{name:'New task title'});
  await capture.fill('Pack the camp stove');
  await capture.press('Enter');
  await hidden(capture);
  await menu();
  await button(/^Open in Editor/).click();
  await visible(by('option',/^Pack the camp stove .*tasks Task/));
  check('TaskNotes used the provisioned copy and Editor read a typed task');
  await menu();
  const provisioned=await openBackup(engine,await download(/^Download full backup/,'Survey.blood'));
  check('preview wrote no durable entries',provisioned.head.seq===6);
  await dismiss();
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
  check('no HTTP requests, page errors, or uncaught exceptions');
}
try{
  await workspace();
}catch(error){
  console.error('Browser errors',errors);
  await shot('failure').catch(()=>{});
  writeFileSync(root+'failure.txt',await page.locator('body').ariaSnapshot().catch(()=>''));throw error;
}finally{await context.close();await browser.close();}
