// Diagnostic only. Inject wall-clock boundaries into a disposable benchmark
// process and its folder worker. Production code, timers and outputs stay
// unchanged when the module is absent. Node >=22.15 required.
// node --import ./scripts/profile-local.mjs scripts/bench-local.mjs --vault
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {writeSync} from 'node:fs';
import {threadId} from 'node:worker_threads';

let last=performance.now();
globalThis.benchStamp=(label,reset=false)=>{
  const t=performance.now();
  writeSync(2,'#phase '+JSON.stringify([threadId,Number(t.toFixed(2)),label,
    Number((reset?0:t-last).toFixed(3))])+'\n');
  last=performance.now();
};
const base=new URL('../',import.meta.url).href;
registerHooks({load(url,context,nextLoad){
  const result=nextLoad(url,context);
  if(!url.startsWith(base))return result;
  let source=String(result.source);
  const file=url.slice(base.length);
  function edit(s,r) {
    const at=source.indexOf(s);
    assert.notEqual(at,-1,file+' no marker '+s);
    source=source.slice(0,at)+r+source.slice(at+s.length);
  }
  function after(s,k) {edit(s,s+';benchStamp('+JSON.stringify(k)+');');}
  function before(s,k) {edit(s,'benchStamp('+JSON.stringify(k)+');'+s);}
  switch (file) {
    case 'lib/local-adapter.mjs':
      edit('execArgv:process.execArgv.filter','execArgv:["--import",'+JSON.stringify(import.meta.url)+'].concat(process.execArgv.filter');
      edit("arg==='--trace-warnings'),","arg==='--trace-warnings')),");
      before("const worker=new Worker","creating worker");
      break;
    case 'lib/local-worker.mjs':
      edit('async function handle(job) {','async function handle(job) { benchStamp("job:"+(job.op??job.action),true);');
      break;
    case 'lib/local-folder.mjs':
      before('const folder=new LocalFolder();','load worker modules');
      after('await folderRuntime(options.backend);','load engine');
      after('folder.#state.recover(folder.#host,folder.#engine,files=>folder.#observe(files));','lease and recover');
      after('const disk=this.#observe(undefined,changed,discard,initial?.disk);','observe');
      after('previous??=this.#state.load();','load previous');
      after('let {view,holds}=this.#state.heldView(disk,this.#limits());','held view');
      after('knownPaths=priorPaths(previous.prior);','assemble prior paths');
      before('const session=await this.#open(state.files,options);','prepare session');
      after('const session=await this.#open(state.files,options);','opened session');
      after('const bindings=reply.rebound?observedBindings(live,previous.prior):reply.bindings;','recompute revisions');
      after('assertOk(reply,\'local_attach\');','admission result');
      before('this.#state.sync(previous,candidate.bindings,candidate.aliases,view,candidate.resources);','before sync');
      after('this.#state.sync(previous,candidate.bindings,candidate.aliases,view,candidate.resources);','sync');
      after('await old?.close();','index identities');
      after('const reply=await this.#session.send(request);','local reply');
      before('await commit(this.#engine,root,files,changes,async()=>{','prepare commit');
      before("if(await this.#guard.check(this.#live,reduced?prepared:''))return files;",'journal prepared');
      before('const times=Object.create(null);','observed changes');
      after('try { await this.#commit(reply,resolution,input);','commit done');
      break;
    case 'lib/local-state.mjs':
      after("const prior=this.#stmt('SELECT * FROM records ORDER BY path').all();",'read identities');
      after('for(const row of stamps.all())previous.set(row[0],row);','read prior stamps');
      before('return {prior,aliases:Object.fromEntries(names.map(({name,id})=>[name,id])),previous_resources,[observationCache]:previous};','read definitions');
      before('const cache=this.#refresh(previous[observationCache],live,bindings,resources);','compare IDs');
      after('const cache=this.#refresh(previous[observationCache],live,bindings,resources);','compare accepted');
      break;
    case 'lib/local-guard.mjs':
      after('const head=await reader.take(8);','read snapshot');
      after('const rows=JSON.parse(decoder.decode(await reader.take(length)));','parse snapshot');
      after('const bodies=await reader.take(total);','receive bodies');
      after('let view=snapshotView(rows,limits,bodies);','join bodies');
      before('return {disk:view,guard,frame:folderFrame(rows,bodies)};','prepare header');
      break;
    case 'lib/session.mjs':
      before('const message = request[folderColumns] ? JSON.stringify(request) : stringify(request);','params');
      after('const message = request[folderColumns] ? JSON.stringify(request) : stringify(request);','serialize');
      edit('const result = parse(await this.#transport.command(message));',
        'const response=await this.#transport.command(message);benchStamp("execute "+request.action);const result=parse(response);benchStamp("parse reply");');
      break;
    case 'lib/journal.mjs':
      before('const backupIndex=names.indexOf(migration?.backup);','validate paths');
      after('syncDir(staging);','stage files');
      after('if(hooks?.prepared)hooks.prepared(journal,sha(data));','prepare identities');
      after('const current = yield rescan();','rescan');
      break;
    default:return result;
  }
  return {...result, source};
}});
