// Opt-in integration checks. Use a disposable Chrome profile, since these
// tests exercise reloads and removal of the Creek survey example itself.
import {createRequire} from 'node:module';
import {strict as assert} from 'node:assert';
import {join} from 'node:path';
import {mkdirSync,readFileSync,rmSync,writeFileSync,mkdtempSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {openReplica,openReplicaLog} from 'mdbase-blood/node';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||'playwright');
const url=process.env.EXCHANGE_URL||'file:///config/work/exchange.html';
if(!url.startsWith('file:///')||!process.env.CDP||process.env.EXCHANGE_TEST_RESET!=='1')
  throw Error('Use a disposable desktop, CDP, a file URL and EXCHANGE_TEST_RESET=1');
const root='build/browser-tests/exchange/';
mkdirSync(root,{recursive:true});
const browser=await chromium.connectOverCDP(process.env.CDP);
const context=browser.contexts()[0];
const errors=[],requests=[];
function watch(page){
  page.setDefaultTimeout(11000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});
  page.on('dialog',async d=>{errors.push(d.message());await d.dismiss();});
  return page;
}
const page=watch(await context.newPage());
const temp=mkdtempSync(join(process.env.MDBASE_TEST_DIR||root,'transfer-'));
const idle=(p=page)=>p.waitForSelector('body[aria-busy="false"]');
const click=async(sel,p=page)=>{await p.locator(sel).click();await idle(p);};
const read=(sel,p=page)=>p.locator(sel).textContent();
const val=(sel,p=page)=>p.locator(sel).inputValue();
const fill=(sel,value,p=page)=>p.locator(sel).fill(value);
const snap=async name=>{await page.bringToFront();await page.screenshot({path:root+name+'.png',timeout:24000,fullPage:true});};
const check=(name,ok)=>{assert.ok(ok,name);console.log('ok',name);};
async function clean(){
  await click('#reset');await click('#modal .danger');
  assert.equal(await read('#depth'),'0 entries');
  assert.equal(await read('#warning'),'');
  await page.evaluate(()=>scrollTo(0,0));
}
async function layout(width,height){
  await page.setViewportSize({width,height});
  const dims=await page.evaluate(()=>({
    width:document.documentElement.scrollWidth,visible:document.documentElement.clientWidth,panes:[...document.querySelectorAll('article')].map(n=>n.getBoundingClientRect().top),
    content:document.querySelector('main').getBoundingClientRect().right,
    clipped:[...document.querySelectorAll('button:not(:disabled),button.enqueue,.controls,.bridge,.badge,.network')].filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>n.className)
  }));
  assert(dims.width<=dims.visible,JSON.stringify(dims));
  assert(dims.content<=dims.visible-8,JSON.stringify(dims));
  assert.deepEqual(dims.clipped,[]);
  const [a,b]=dims.panes;
  check(width+'px layout',width>760?a===b:b>a);
}
try {
  await page.setViewportSize({width:1440,height:930});
  await page.goto(url);await page.bringToFront();await idle();
  check('IndexedDB and WASM ready',await read('#saved')==='Saved in this browser');
  if(await read('#depth')!=='0 entries'||await read('#network')!=='Both up to date')await clean();
  check('two copies of the task',await val('#field .title')==='Print maps'&&await val('#desk .title')==='Print maps');
  await page.evaluate(()=>scrollTo(0,0));
  await snap('start');
  for(const width of [1440,1152,961,900,761,740,571,490,390,320]){
    await layout(width,width<760?848:930);
    if(width===390||width===320||width===761)await snap('start-'+width);
  }
  await layout(1330,900);
  await click('#move');
  check('field and desk queued independently',await val('#field .title')==='Print creek map'&&
    await read('#desk .path')==='Tasks/Ridge map.md'&&await read('#depth')==='0 entries');
  await click('#drop');
  await click('#both');
  check('dropped reply after commit',await read('#depth')==='1 entry'&&/missed/.test(await read('#notice'))&&
    await read('#field .badge')==='1 queued'&&await read('#field .seq')==='Starting copy');
  await snap('lost');
  await page.reload();await idle();
  check('reload kept both offline queues',await read('#network')==='2 queued'&&await read('#depth')==='1 entry');
  await click('#desk .exchange');
  check('desk learned the edit and published the rename',await read('#depth')==='2 entries'&&
    await read('#desk .seq')==='Confirmed #2'&&await val('#desk .title')==='Print creek map');
  await click('#both');
  check('recover without duplicate entries',await read('#network')==='Both up to date'&&await read('#depth')==='2 entries');
  check('rewritten link in both views',(await read('#field .link pre')).includes('[[Tasks/Ridge map|the paper maps]]')&&
    await read('#desk .link pre')===await read('#field .link pre'));
  await click('#field .source');
  check('preserved YAML comment',/Keep the paper set/.test(await read('#inside pre')));
  await click('#dismiss');
  await click('#titles');await click('#both');
  check('review retained sides',await page.isVisible('#resolution')&&
    /Print creek map/.test(await read('#resolution'))&&/Print ridge map/.test(await read('#resolution')));
  await snap('resolution');
  await click('input[value="lost"]');await click('#resolve');
  check('logged resolution',await page.isHidden('#resolution')&&await read('#depth')==='5 entries'&&
    await val('#field .title')===await val('#desk .title')&&/ridge/.test(await val('#desk .title')));
  await page.reload();await idle();
  check('resolution survives reload',await page.isHidden('#resolution')&&/ridge/.test(await val('#desk .title'))&&
    (await read('#entries li:first-child')).includes('Resolve conflict'));
  await clean();
  await fill('#desk .body','Independent draft\n');
  await fill('#field .title','Checked by hand');
  await page.press('#field .title','Control+Enter');await idle();
  await click('#field .exchange');
  check('one device sync leaves the other draft editable',await val('#desk .body')==='Independent draft\n'&&
    await page.isEnabled('#desk .enqueue')&&await page.isDisabled('#both'));
  await click('#desk .enqueue');await click('#both');
  check('disjoint edits merged',await val('#field .body')==='Independent draft\n'&&await val('#desk .title')==='Checked by hand');
  await click('#field .rename');await fill('#filename','Trail & creek');
  await click('#inside .primary');await click('#both');
  check('manual rename',await read('#desk .path')==='Tasks/Trail & creek.md');
  await click('#desk .done input');await click('#desk .enqueue');await click('#both');
  check('typed status edit reaches field',await page.isChecked('#field .done input'));
  await fill('#field .title','');
  await click('#field .enqueue');
  check('invalid title stays editable',await val('#field .title')===''&&
    /needs a title/.test(await read('#warning'))&&await page.isEnabled('#field .cancel'));
  await click('#field .cancel');
  await clean();

  const other=watch(await context.newPage());
  try{
    await other.goto(url);await other.bringToFront();await idle(other);
    await fill('#field .title','Other tab',other);
    await click('#field .enqueue',other);
    await page.bringToFront();
    await fill('#field .title','Stale tab');await click('#field .enqueue');
    check('stale tab did not overwrite and kept its draft',/Another tab/.test(await read('#warning'))&&await val('#field .title')==='Stale tab');
    await click('#field .cancel');await click('#reload');
    check('refresh sees the durable winner',await val('#field .title')==='Other tab');
    await other.bringToFront();await click('#both',other);
    await page.bringToFront();await click('#reset');await click('#modal .danger');
    check('stale group removal refused',/Another tab/.test(await read('#warning')));
    await page.reload();await idle();
    check('no partial deletion',await read('#depth')==='1 entry'&&await val('#field .title')==='Other tab'&&await val('#desk .title')==='Other tab');
    await clean();
    await other.bringToFront();await fill('#desk .title','Wrong generation',other);
    await click('#desk .enqueue',other);
    check('reused names reject previous generation',/Another tab/.test(await read('#warning',other)));
    await click('#desk .cancel',other);
  }finally{await other.close();await page.bringToFront();}

  for(const name of ['field','desk']){
    await fill('#'+name+' .title',name+' title');
    await fill('#'+name+' .body',name+' <svg onload="throw 1"></svg>\n');
    await layout(320,790);
    if(name==='field')await snap('draft-320');
    await click('#'+name+' .enqueue');
  }
  await click('#both');
  check('two independent choices',await page.locator('#resolution fieldset').count()===2);
  await layout(390,850);
  await snap('resolution-390');
  await click('fieldset:has-text("Markdown body") input[value="lost"]');
  await click('#resolve');
  check('narrow screen resolves one body with no markup execution',await val('#field .body')==='desk <svg onload="throw 1"></svg>\n'&&
    await val('#desk .title')==='field title'&&await page.isHidden('#resolution'));
  await clean();
  await layout(1360,930);
  await click('#move');await click('#files');
  await snap('archives');
  async function download(name){
    const [file]=await Promise.all([page.waitForEvent('download'),click('#export-'+name)]);
    assert.equal(file.suggestedFilename(),'creek-'+name+'.json');
    const path=await file.path();
    // Over a remote CDP connection the path is on the disposable desktop.
    const text=process.env.DESK?execFileSync('desk',['exec',process.env.DESK,'--','cat',path],
      {encoding:'utf8',timeout:45000,maxBuffer:16*1024*1024}).trim():readFileSync(path,'utf8').trim();
    assert.equal(JSON.parse(text).format,'mdbase-blood/replica/1');
    return text;
  }
  const initial=await download('log'),portable=await download('field');
  const run=(command,args,input)=>execFileSync(command,args,{encoding:'utf8',input,timeout:45000,maxBuffer:16*1024*1024});
  const cli=(args,input)=>run('build/mdbase',['exchange',...args],input);
  const save=(name,text)=>{
    const file=join(temp,name);writeFileSync(file,text,{flag:'wx'});return file;
  };
  const logFile=save('creek-log.json',initial),fieldFile=save('creek-field.json',portable);
  const terminal=save('terminal.json',cli(['fork',logFile,'terminal']));
  const task=JSON.stringify({op:'update',id:'maps',patch:{status:'done'}});
  const done=save('done.json',cli(['edit',terminal,'complete-survey','-'],task));
  const report=save('report.json',cli(['sync',logFile,fieldFile,done]));
  const extension=cli(['select',report,'--only','log']);
  const client=JSON.parse(cli(['inspect','-'],cli(['select',report,'--only','peer:terminal'])));
  check('terminal queued and confirmed a second edit',client.head.seq===2&&client.pending===0&&
    client.receipts['complete-survey'].state==='confirmed'&&client.receipts['complete-survey'].seq===2);
  const backend='native';
  const field=await openReplica({backend,archive:portable});
  const log=await openReplicaLog({backend,archive:extension});
  try{
    check('native reopened Chrome download and terminal response',field.pending===1&&log.head.seq===2);
    await field.sync(log);
    const again=await field.sync(log);
    check('native retry added no entries',log.head.seq===2&&field.pending===0&&again.receipts.length===0);
  }finally{await field.close();await log.close();}
  async function upload(text,valid=true){
    await page.locator('#load').setInputFiles({name:'return.json',mimeType:'application/json',buffer:Buffer.from(text)});
    await page.waitForFunction(success=>!document.getElementById('modal').open&&
      (success?document.getElementById('notice').textContent.includes('added'):document.getElementById('warning').textContent),valid);
    await idle();
  }
  await upload(extension.replace('complete-survey','broken-client'),false);
  check('corrupt upload refused without losing queued drafts',await read('#depth')==='0 entries'&&
    await read('#network')==='2 queued'&&/integrity/.test(await read('#warning')));
  await click('#files');
  await upload(extension);
  check('atomic import did not replace local queues',await read('#depth')==='2 entries'&&
    await read('#network')==='2 queued');
  await page.reload();await idle();await click('#both');
  check('Chrome consumed native output exactly once after reload',await read('#depth')==='3 entries'&&
    await page.isChecked('#desk .done input')&&await page.isChecked('#field .done input')&&
    await val('#desk .title')==='Print creek map'&&await read('#field .path')==='Tasks/Ridge map.md');
  await snap('native');
  await click('#files');
  const synced=await openReplica({backend,archive:await download('desk')});
  try{
    check('return download has confirmed device and native edit',synced.head.seq===3&&synced.pending===0&&
      (await synced.receipt('complete-survey')).seq===2&&(await synced.record('Tasks/Ridge map.md')).frontmatter.status==='done');
  }finally{await synced.close();}
  const shared=join(temp,'creek.sqlite'),editor=join(temp,'folder');
  const peer=(args,input,dir)=>run(process.execPath,['--no-warnings','bin/mdbase-blood.mjs',...(dir?['-C',dir]:[]),'peer',...args],input);
  mkdirSync(editor);
  const resumed=await download('log');
  const imported=JSON.parse(peer(['import',shared,'-','--apply','--create-only'],resumed));
  const joined=JSON.parse(peer(['join',shared,'editor','--native','--apply'],undefined,editor));
  const path=join(editor,'Tasks','Ridge map.md'),note=readFileSync(path,'utf8');
  check('folder joined the real three-entry log',imported.added===3&&joined.head.seq===3&&
    joined.ids.maps==='Tasks/Ridge map.md'&&note.includes('Print creek map')&&
    readFileSync(join(editor,'Itinerary.md'),'utf8').includes('[[Tasks/Ridge map|the paper maps]]'));
  const line='Trailhead checked on paper.';
  writeFileSync(path,note+'\n'+line+'\n');
  const result=JSON.parse(peer(['sync',shared,'--apply'],undefined,editor));
  check('folder captured one outside edit',result.pending===0&&result.head.seq===4);
  const extended=peer(['log',shared]);
  await upload(extended);
  check('Chrome received the folder log',await read('#depth')==='4 entries');
  await click('#both');await page.reload();await idle();
  check('outside edit reached both browser copies and survived reload',
    (await val('#desk .body')).includes(line)&&(await val('#field .body')).includes(line)&&
    await read('#network')==='Both up to date'&&await val('#field .title')==='Print creek map'&&
    await page.isChecked('#field .done input')&&await read('#depth')==='4 entries');
  await click('#files');
  const final=JSON.parse(cli(['inspect','-'],await download('field')));
  check('final browser export reopens in native Blood with byte-identical files',
    final.visible.files['Tasks/Ridge map.md']===readFileSync(path,'utf8')&&
    final.visible.files['Itinerary.md']===readFileSync(join(editor,'Itinerary.md'),'utf8')&&
    final.head.seq===4&&final.pending===0);
  await click('#dismiss');await snap('editor');
  await clean();
  check('no page or console errors',errors.length===0);
  check('no HTTP requests',requests.length===0);
} catch(e){
  await snap('failure').catch(()=>{});
  console.error('Page',await page.evaluate(()=>document.body.innerText.slice(0,1000)).catch(()=>''),errors,requests);
  throw e;
} finally {
  rmSync(temp,{recursive:true,force:true});
  await page.close().catch(()=>{});
  await browser.close();
}
