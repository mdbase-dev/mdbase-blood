import {wasmSessions} from '../../lib/session.mjs';
import {hostedSessions} from '../../lib/saved-session.mjs';
import {openDatabase} from '../../lib/browser-idb.mjs';
import {sampleFiles} from './samples.mjs';

const limit = 24 * 1024 * 1024;
const encoder = new TextEncoder();
function allowed(count,size) {
  if(count>15000) throw Error('Choose a collection with at most 15,000 files.');
  if(size>limit) throw Error('This example accepts up to 24 MiB of text.');
}
function checked(files,allowEmpty=false) {
  if (!files || typeof files!=='object' || Array.isArray(files)) throw Error('Expected a JSON object mapping paths to text.');
  const paths = Object.keys(files);
  if(!paths.length&&!allowEmpty) throw Error('There are no readable files here. Choose a folder with Markdown files.');
  allowed(paths.length,0);
  let size = 0;
  for(const name of paths) {
    if(typeof files[name]!=='string') throw Error('Expected text for '+name);
    size += encoder.encode(name).length + encoder.encode(files[name]).length;
    allowed(paths.length,size);
  }
  return Object.assign(Object.create(null),files);
}

function requireValid(result) {
  if(result.valid) return result;
  const first = result.results?.find(r=>r.error || !r.valid);
  const issue = first?.issues?.[0] ?? first?.diagnostics?.[0] ?? result.catalog?.diagnostics?.[0];
  const error = result.error ?? first?.error ?? issue;
  const code = error?.code ?? 'Operation failed';
  const detail = issue?.message ?? error?.message ?? error?.details?.reason;
  const field = issue?.field ?? error?.field;
  throw new Error([field, detail ?? code.replaceAll('_',' '), detail && '('+code+')'].filter(Boolean).join(' '));
}

// Keep the file bytes only for exact undo/redo and export. Record parsing,
// mutation, validation, query and Bases execution all run in Blood.
export async function createWorkspace(bytes,samples,storage=openDatabase) {
  const open = await wasmSessions(bytes);
  let db, files, preview, history = [], cursor = 0, retained = 0;
  const state = ()=>({catalog:db.catalog,version:db.version,undo:cursor>0,redo:cursor<history.length,saved:db.info});
  let library;
  async function copies() {
    if(!library) {
      const store = await storage('playground');
      library = hostedSessions(open,{
        ...store,
        publish(prior,head,rows,removed) {
          allowed(head.count,head.bytes);
          return store.publish(prior,head,rows,removed);
        }
      });
    }
    return library;
  }
  async function replace(next) {
    await db?.close();
    db=next;
    preview=undefined;
  }

  function remember(changes) {
    const paths = Object.keys(changes);
    if(!paths.length) return;
    const before = Object.create(null);
    let weight = 0;
    for(const path of paths) {
      before[path] = files[path] ?? null;
      weight += path.length + (before[path]?.length??0) + (changes[path]?.length??0);
    }
    for(const stale of history.splice(cursor)) retained -= stale.weight;
    history.push({before,after:changes,weight});
    retained += weight;
    while(history.length>1 && (history.length>40 || retained>limit)) retained -= history.shift().weight;
    cursor = history.length;
    patch(changes);
  }
  function patch(changes) {
    for(const [path,doc] of Object.entries(changes)) {
      if(doc===null) delete files[path];
      else files[path] = doc;
    }
    preview = undefined;
  }

  return async (kind,args={})=>{
    switch(kind) {
      case 'saved': return (await copies()).list();
      case 'copy': {
        if(args.version!==db.version) throw Error('Check the current collection before saving again.');
        const next=await (await copies()).create(args.name,files);
        await replace(next);
        return state();
      }
      case 'remove': {
        const active=args.info.id===db.info?.id;
        if(active&&args.info.version!==db.version) throw Error('Reopen the latest version before removing it.');
        // Keep a working in-memory copy of the active collection even when
        // the user removes it from storage.
        const memory=active?await open(files):undefined;
        try {await (await copies()).remove(args.info);}
        catch(e){await memory?.close();throw e;}
        if(active)await replace(memory);
        return state();
      }
      case 'open': {
        let input,next;
        if(args.saved) {
          next=await (await copies()).open(args.saved.name);
          try {
            if(next.info.id!==args.saved.id)throw Error('This browser copy has been replaced. Choose it again.');
            input=checked(await next.snapshot(),true);
          }catch(e){await next.close();throw e;}
        }else{
          input=checked(Object.hasOwn(args,'files')?args.files:sampleFiles(samples,args.sample));
          next=await open(input);
        }
        await replace(next);
        files = input;
        history = [];
        cursor = retained = 0;
        preview = undefined;
        return state();
      }
      case 'bases': {
        const reply = await db.plan({op:'list_bases'});
        if(reply.results[0].error?.detail==='bases_contract_not_installed') return [];
        return requireValid(reply).results[0].bases;
      }
      case 'base': {
        const start = performance.now();
        const result = await db.executeBase(args.path,{property_types:{due:'date',scheduled:'date'},index:args.index});
        return {...result,ms:performance.now()-start};
      }
      case 'query': {
        const start = performance.now();
        const reply = await db.plan({...args,op:'query'});
        const result = requireValid(reply).results[0];
        return {...result,ms:performance.now()-start};
      }
      case 'validate':
        return (await db.plan({op:'validate_all'})).results[0];
      case 'read': {
        const reply = await db.plan({op:'validate',path:args.path});
        const result = reply.results[0];
        if(result.error) requireValid(reply);
        return result;
      }
      case 'versions': {
        const current = files[args.path];
        if (typeof current !== 'string') throw Error('Open the note again.');
        let previous;
        for(let i=cursor-1;i>=0;i--) {
          if (!Object.hasOwn(history[i].before,args.path)) continue;
          previous=history[i].before[args.path];
          break;
        }
        return {previous:previous??undefined,example:current===samples.tasks?.['Tasks/Print maps.md']};
      }
      case 'merge': {
        preview=undefined;
        const operation={...args.operation,op:'preview_merge'};
        const result=requireValid(await db.plan(operation,{ifVersion:args.version}));
        return result.results[0];
      }
      case 'save': {
        const result = requireValid(await db.run(args.operation,{ifVersion:args.version}));
        remember(result.changes);
        return {...state(),path:result.results[0].path,paths:Object.keys(result.changes)};
      }
      case 'preview': {
        preview = undefined;
        const result = requireValid(await db.plan(args.operation,{ifVersion:args.version}));
        preview = {version:result.version,changes:result.changes,path:result.results[0].path};
        return preview;
      }
      case 'apply': {
        if (!preview || args.version!==preview.version) throw Error('Preview the change again.');
        const {version,changes,path} = preview;
        requireValid(await db.sync(changes,{ifVersion:version}));
        remember(changes);
        preview = undefined;
        return {...state(),path,paths:Object.keys(changes)};
      }
      case 'undo':
      case 'redo': {
        const backwards = kind==='undo';
        const entry = history[backwards?cursor-1:cursor];
        if(!entry) throw Error('No more changes to '+kind+'.');
        const changes = backwards ? entry.before : entry.after;
        requireValid(await db.sync(changes,{ifVersion:args.version}));
        cursor += backwards?-1:1;
        patch(changes);
        return state();
      }
      case 'export': return db.snapshot();
      case 'close':
        await db?.close();
        library?.close();
        return;
      default: throw Error('Unknown workspace command');
    }
  };
}
