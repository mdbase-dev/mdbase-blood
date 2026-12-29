// Observe a trusted local directory by comparing complete scans. A live scan
// closes a membership window only after both halves of a move can be seen.
// Manual scans model a single reconciliation after a disconnected interval.
import {realpathSync} from 'node:fs';
import {observeDirectory,observedTimes} from './directory.mjs';
import {openSession} from './native-session.mjs';
import {stringify} from './engine.mjs';

function difference(previous, current) {
  const changes = Object.create(null), previousIds = Object.create(null), fileIds = Object.create(null);
  let structural = false;
  for (const path of Object.keys(previous.files)) {
    if (Object.hasOwn(current.files,path)) continue;
    changes[path] = null;
    structural = true;
    const old = previous.sources.get(path);
    if (old) previousIds[path] = old.id;
  }
  for (const path of Object.keys(current.files)) {
    if (previous.files[path] === current.files[path]) continue;
    changes[path] = current.files[path];
    if (!Object.hasOwn(previous.files,path)) {
      structural = true;
      const added = current.sources.get(path);
      if (added) fileIds[path] = added.id;
    }
  }
  return {changes,previousIds,fileIds,structural};
}

function subscribe(set, listener) {
  if (typeof listener !== 'function') throw new TypeError('Expected a listener function');
  set.add(listener);
  return ()=>{ set.delete(listener); };
}

// Listener exceptions, including rejected promises, never undo the accepted
// observation or prevent delivery to another subscriber.
function deliver(listeners,value,failed) {
  for (const listener of [...listeners]) {
    try { Promise.resolve(listener(value())).catch(failed); }
    catch (error) { failed(error); }
  }
}

export async function startWatch(engine, directory, options) {
  const root = realpathSync(directory);
  const {intervalMs=1000,windowMs=5000,signal} = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs<0 || intervalMs>2147483647)
    throw new RangeError('Invalid polling interval');
  if (!Number.isSafeInteger(windowMs) || windowMs<5000) throw new RangeError('Move windows require at least 5000 ms');
  signal?.throwIfAborted();
  const listeners = new Set(), errors = new Set();
  if (options.onChange) subscribe(listeners,options.onChange);
  if (options.onError) subscribe(errors,options.onError);
  let accepted = observeDirectory(engine,root,options);
  let recent = accepted;
  const db = await openSession(accepted.files,options.fileTimes?{...options,mtimes:observedTimes(accepted)}:options);
  let timer, closing, start, lastError, running = Promise.resolve();
  let verifiedAt = performance.now();
  const report = error=>deliver(errors,()=>error,()=>{});
  function requireOpen() {
    if (closing) throw new Error('Directory watcher is closed');
  }

  async function scan(manual) {
    requireOpen();
    const now = performance.now();
    const verify = manual || now-verifiedAt >= 30000;
    const current = observeDirectory(engine,root,options,verify?undefined:recent);
    recent = current;
    if (verify) verifiedAt = now;
    const {changes,previousIds,fileIds,structural} = difference(accepted,current);
    // A note can disappear and return while an editor replaces it. Always
    // compare the final bytes to the last published state.
    if (!structural) start = undefined;
    else if (intervalMs) {
      start ??= now;
      if (now-start < windowMs) return {version:db.version,events:[],pending:true};
    }
    const mtimes=options.fileTimes?observedTimes(current,accepted):undefined;
    if (!Object.keys(changes).length && (!mtimes||!Object.keys(mtimes).length)) {
      accepted = current;
      lastError = undefined;
      return {version:db.version,events:[],pending:false};
    }
    const before=db.version;
    const result = await db.observe(changes,{previousIds,fileIds,mtimes,ifVersion:before});
    if (!result.valid) {
      const issue = result.catalog?.diagnostics?.[0] ?? result.error;
      throw new Error('Observation rejected: '+stringify(issue),{cause:result});
    }
    accepted = current;
    lastError = undefined;
    start = undefined;
    const batch = {version:result.version,events:result.events,pending:false};
    if ((batch.events.length || (options.fileTimes&&result.version!==before)) && !closing) deliver(listeners,()=>structuredClone(batch),report);
    return batch;
  }

  function enqueue(manual) {
    if (closing) return Promise.reject(new Error('Directory watcher is closed'));
    const observed = running.then(()=>scan(manual));
    running = observed.catch(error=>{
      if (closing) return;
      const repeated = lastError?.message === error.message;
      lastError = error;
      if (!repeated) report(error);
    });
    return observed;
  }

  function schedule() {
    if (!intervalMs || closing) return;
    timer = setTimeout(async()=>{
      try { await enqueue(false); } catch { /* reported by enqueue */ }
      schedule();
    },intervalMs);
  }

  function close() {
    if (closing) return closing;
    clearTimeout(timer);
    listeners.clear();
    errors.clear();
    signal?.removeEventListener('abort',close);
    closing = running.then(()=>db.close());
    return closing;
  }
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort',close,{once:true});
  schedule();
  return {
    root,
    get version() { return db.version; },
    get catalog() { return db.catalog; },
    get lastError() { return lastError; },
    get closed() { return !!closing; },
    onChange(listener) { requireOpen(); return subscribe(listeners,listener); },
    onError(listener) { requireOpen(); return subscribe(errors,listener); },
    refresh() { return enqueue(true); },
    read(path) { requireOpen(); return db.read(path); },
    query(query) { requireOpen(); return db.query(query); },
    listBases(options) { requireOpen(); return db.listBases(options); },
    executeBase(path,options) { requireOpen(); return db.executeBase(path,options); },
    explainBase(path,options) { requireOpen(); return db.explainBase(path,options); },
    plan(operations) { requireOpen(); return db.plan(operations); },
    snapshot() { requireOpen(); return db.snapshot(); },
    close,
    [Symbol.asyncDispose]:close
  };
}
