#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RecordHistory, watchDirectory, openDirectory, loadTypePack, recoverDirectory, parse, loadEngine } from '../lib/node.mjs';

import {formatReply} from '../lib/engine.mjs';

const help = `mdbase-blood [-C directory] [--native] [--apply] command [arguments]

  describe                          Catalog, settings and record counts
  catalog                           Resolved types, contracts, digests and diagnostics
  types                             Load and check type definitions
  type NAME                         Read a definition by type name
  type-path FILE                    Check the name and derive the destination
  create-type FILE                  Install a new definition from FILE or stdin (-)
  read PATH                         Record, effective fields and revisions
  resources                         List definition files and revisions
  resource PATH                     Read one raw definition and revision
  put-resource PATH FILE            Replace UTF-8 source from FILE or stdin (-)
    --create-only | --if-revision HASH
  delete-resource PATH              Remove a resource, optional --if-revision HASH
  contracts [ID] | get-contract PATH ID@VERSION [--type NAME]
  map-contract PATH_OR_DASH ID@VERSION FIELDS [--type NAME] [--unset JSON]
  create-contract PATH_OR_DASH ID@VERSION FIELDS [--type NAME] [--body TEXT]
  update-contract PATH ID@VERSION FIELDS [--type NAME] [--unset JSON] [--promote]
       [--if-contract-digest HASH] [--if-implementation-digest HASH]
  migrate [--task-contract FILE] [--replace-random uuid|ulid] [--diff | --review FILE [--apply]]
  restore-migration --review FILE [--diff | --apply]
  assess-setup APP [--records FILE] [--adopt JSON]
  apply-setup APP --review FILE [--records FILE] [--apply]
  assess-definitions APP [--adopt JSON]
  assess-pack PACK                  Review a local directory or JSON provision
  apply-pack PACK --assessment-digest HASH
    --installed-by ID --adopt JSON --target-overrides JSON
    --preserve-seed-targets JSON --allow-downgrade
  validate [PATH]                   Check one record or the whole collection
  page [QUERY OPTIONS] [--after FILE]  Resume a sorted page
  profile [QUERY OPTIONS]            Check index eligibility for filtering and sorting
  explain [QUERY OPTIONS]            Show the candidate filter and data requirements
  query [--type T] [--where CEL]    Also --select a,b --sort a,-b --limit N
  --file-times                      Include local file.mtime for query, page, base and view
  watch [query | base PATH [INDEX]]  Stream ready and change batches as NDJSON
    --interval MS --count N         Poll interval and optional batch count
  views                             List named collection views
  view PATH ID                      Execute a named view
  bases                             Discover Obsidian Bases views
  base PATH [INDEX]                 Run a saved view by zero-based index
    --candidates                    Use safe raw-property prefiltering
    --group-order view|first_seen    Order groups by view key or first encounter
  explain-base PATH [INDEX]         Show filter candidates and property requirements
    --candidate-paths               Include paths retained for exact evaluation
                                    [--limit N [--offset N]] [--row-properties title,status]
    --property-types JSON           Property type map (default {})
    --timezone ZONE --clock ISO     Override collection zone and host clock
  create PATH JSON                  Create from frontmatter and optional --body
  update PATH JSON                  Patch frontmatter and optional --body
  strategies PATH [--select LIST]   Inspect this note's merge rules
  merge PATH FILE --base ORIGINAL   Review conflicts and the proposed document
  save PATH FILE --base ORIGINAL    Merge a UTF-8 document (FILE may be -)
    --resolution JSON               Reviewed digest and one choice per conflict
    --base-path PATH --to PATH      Original and proposed paths if renamed
  rename FROM TO [--update-refs]    Optionally rewrite incoming links
  delete PATH                       Remove a record
  run JSON                          Collection operation or array, use - for stdin
  recover                           Inspect an interrupted write, --apply to recover
  peer init COLLECTION DEVICE       Track a Markdown directory (--apply)
  peer join LOG.sqlite DEVICE       Check out a log into a fresh folder (--apply)
  peer status | export              Show local state or write the peer to stdout
  peer recover                      Finish an interrupted checkout (--apply)
  peer capture | edit ID INPUT      Queue file edits or a JSON mutation (--apply)
  peer sync LOG.sqlite              Exchange verified pages (--apply, --limit N)
  peer repair LOG.sqlite            Check or refill shared attachment bytes (--apply)
    --create-only                   Start a new log on sync/import, or a fresh store on repair
  peer log LOG.sqlite               Write a portable log to stdout
  peer import LOG.sqlite ARCHIVE    Extend from a portable log (--apply)
  peer accept ID...                 Replace all reviewed held edits (--apply)
  peer resolve CHOICES              Settle every hold from a JSON array (--apply)
    --attachments                   Track ordinary files too, on init or join
    --shared-files FILE.sqlite      Attachment bytes beside the log, on join, sync or repair
  peer attachment REVISION FILE     Save a stored version to a new file (--apply)
  history FILE [--archive]          Replay note and file edits or verify an archive
  replay                            Read a raw Blood operation log on stdin

Writes default to preview. Use --apply to commit the displayed changes.
Pass --if-revision HASH for a conditional update, save, rename or delete.
Use --compact for one-line JSON. The default backend is WebAssembly.
`;
const string = {type:'string'}, boolean = {type:'boolean'};

function operation(argv, options, engine) {
  const [name,a,b] = argv;
  const check = (min, max=min) => {
    if (argv.length-1 < min || argv.length-1 > max) throw Error('Invalid arguments for ' + name);
  };
  const json = arg => parse(arg === '-' ? readFileSync(0,'utf8') : arg);
  const text = path => new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(readFileSync(path === '-' ? 0 : path));
  const csv = source => source.split(',').map(s=>s.trim());
  const rev = {if_revision:options['if-revision']};
  const body = options.body === undefined ? {} : {body:options.body};
  const packFlags=['installed-by','target-overrides','adopt','preserve-seed-targets','allow-downgrade'];
  const accepts = {
    'get-contract':['type'],'map-contract':['type','unset','promote'],
    'create-contract':['type','body','if-contract-digest','if-implementation-digest'],
    'update-contract':['type','body','unset','promote','if-revision','if-contract-digest','if-implementation-digest'],
    'assess-setup':['records','clock','adopt'],'assess-definitions':['adopt'],
    'apply-setup':['review','records','adopt','collection-revision','assessment-digest'],
    'assess-pack':packFlags,'apply-pack':[...packFlags,'assessment-digest'],
    'put-resource':['if-revision','create-only'],'delete-resource':['if-revision'],
    page:['type','where','select','sort','limit','body-in-results','clock','after'],
    profile:['type','where','select','sort','limit','offset','body-in-results','clock'],
    explain:['type','where','select','sort','limit','offset','body-in-results','clock'],
    query:['type','where','select','sort','limit','offset','body-in-results','clock'],
    base:['property-types','timezone','clock','if-revision','limit','offset','row-properties','group-order','candidates'],
    'explain-base':['property-types','timezone','clock','if-revision','candidate-paths'],
    strategies:['select'],merge:['base','to','base-path','if-revision'],
    save:['base','to','base-path','if-revision','update-refs','resolution'],
    create:['body'],update:['body','if-revision'],delete:['if-revision'],rename:['if-revision','update-refs'],
  };
  for (const key of Object.keys(options)) {
    if (key==='file-times'&&['query','page','base','explain-base','view'].includes(name)) continue;
    if (['directory','apply','compact','native'].includes(key) || accepts[name]?.includes?.(key)) continue;
    throw Error('Option --' + key + ' is not used by ' + name);
  }
  switch(name) {
    case 'contracts':
      check(0,1);
      if (options.apply) throw Error('contracts cannot apply changes');
      return {op:'get_data_contracts',contract:a};
    case 'get-contract':
    case 'map-contract':
    case 'create-contract':
    case 'update-contract': {
      const read=name==='get-contract',map=name==='map-contract';
      check(read?2:3);
      if ((read||map) && options.apply) throw Error(name+' cannot apply changes');
      const at=b.lastIndexOf('@'),version=b.slice(at+1);
      if (at<1 || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9a-zA-Z.-]+)?(?:\+[0-9a-zA-Z.-]+)?$/.test(version))
        throw Error('Use ID@VERSION with an exact version');
      const op=read?'get_contract':map?'map_contract_write':name==='create-contract'?'create_contract_record':'update_contract_record';
      const request={op,contract:b.slice(0,at),version,type:options.type};
      if (a!=='-' || (!map && name!=='create-contract')) request.path=a;
      if (read) return request;
      request.fields=json(argv[3]);
      if (!request.fields || Array.isArray(request.fields) || typeof request.fields!=='object') throw Error('Expected a JSON object');
      if (options.unset!==undefined) {
        request.unset=parse(options.unset);
        if (!Array.isArray(request.unset)) throw Error('--unset expects a JSON array of field names');
      }
      return {...request,...body,...rev,promote:options.promote,if_contract_digest:options['if-contract-digest'],
        if_implementation_digest:options['if-implementation-digest']};
    }
    case 'assess-definitions':
    case 'assess-setup':
    case 'apply-setup': {
      check(1);
      if (name!=='apply-setup' && options.apply) throw Error('Only apply-setup accepts --apply');
      if ([a,options.review,options.records].filter(s=>s==='-').length>1) throw Error('Only one input can use stdin');
      const flags={};
      for(const key of accepts[name]) {
        if (options[key]!==undefined) flags[key]=['review','records'].includes(key)?text(options[key]):options[key];
      }
      const row={op:'setup_request',name,source:text(a),flags};
      const {results:[result]}=engine({op:'collection',operations:[row]});
      if(!result.valid) throw Error(result.message||'Invalid installer input');
      return result.request;
    }
    case 'assess-pack':
    case 'apply-pack': {
      check(1);
      const apply=name==='apply-pack';
      if (!apply && options.apply) throw Error('Only apply-pack accepts --apply');
      const hash=options['assessment-digest'];
      if (apply && !/^sha256:[0-9a-f]{64}$/.test(hash??''))
        throw Error('Use --assessment-digest with the reviewed assessment hash');
      const op={op:apply?'apply_type_pack':'assess_type_pack',assessment_digest:hash,
        installed_by:options['installed-by'],allow_downgrade:options['allow-downgrade']};
      for (const key of ['adopt','target-overrides','preserve-seed-targets'])
        if (options[key]!==undefined) op[key.replaceAll('-','_')]=parse(options[key]);
      return {...op,...loadTypePack(engine,a)};
    }
    case 'describe': check(0); return {op:'describe'};
    case 'types': check(0); return {op:'load_types'};
    case 'catalog':
    case 'type':
    case 'type-path':
      if (options.apply) throw Error(name+' cannot apply changes');
      if (name==='catalog') { check(0); return {op:'catalog'}; }
      check(1);
      return name==='type'?{op:'get_type',name:a}:{op:'new_type_file',doc:text(a)};
    case 'create-type': check(1); return {op:'create_type',doc:text(a)};
    case 'resources': check(0); return {op:'list_resources'};
    case 'resource': check(1); return {op:'read_resource',path:a};
    case 'put-resource':
      check(2);
      if (options['create-only'] && options['if-revision']!==undefined)
        throw Error('--create-only and --if-revision cannot be combined');
      return {op:'resource_put',path:a,doc:text(b),base_revision:options['if-revision'],must_not_exist:options['create-only']};
    case 'delete-resource':
      check(1);
      return {op:'resource_delete',path:a,base_revision:options['if-revision']};
    case 'read': check(1); return {op:'read',path:a};
    case 'validate': check(0,1); return a ? {op:'validate',path:a} : {op:'validate_all'};
    case 'views': check(0); return {op:'list_views'};
    case 'view': check(2); return {op:'execute_view',path:a,view:b};
    case 'bases': check(0); return {op:'list_bases'};
    case 'explain-base':
    case 'base': {
      check(1,2);
      const index = Number(b ?? 0);
      if (!/^\d+$/.test(b ?? '0') || !Number.isSafeInteger(index)) throw Error('Invalid view index');
      let window;
      if (options.limit!==undefined) {
        const {limit,offset='0'}=options;
        if (![limit,offset].every(n=>/^\d+$/.test(n) && Number.isSafeInteger(Number(n)))) throw Error('Invalid view window');
        window={offset:Number(offset),limit:Number(limit)};
      } else if (options.offset!==undefined) throw Error('--offset requires --limit for a saved view');
      const row_properties=options['row-properties']===undefined?undefined:csv(options['row-properties']);
      return {op:name==='base'?'execute_base':'explain_base',path:a,index,...rev,window,row_properties,
        candidate_paths:options['candidate-paths'],candidate_scan:options.candidates,group_order:options['group-order'],clock:options.clock ?? new Date().toISOString(),
        timezone:options.timezone,property_types:json(options['property-types'] ?? '{}')};
    }
    case 'page':
    case 'profile':
    case 'explain':
    case 'query': {
      check(0);
      const q = {op:name==='explain'?'explain_query':name==='profile'?'query_profile':name==='page'?'query_page':'query', where:options.where, include_body:options['body-in-results']};
      if (options.clock !== undefined) q.clock = options.clock;
      if (name==='page' && options.after!==undefined){
        const prior=parse(text(options.after));
        const token=prior?.meta?prior.meta.next_cursor:prior;
        if (!token || typeof token!=='object'|| Array.isArray(token))throw Error('Expected a nonterminal page or cursor');
        q.after=token;
      }
      if (options.type) q.types = csv(options.type);
      if (options.select) q.select = csv(options.select);
      if (options.sort) q.order_by = csv(options.sort).map(field => field.startsWith('-') ?
        {field:field.slice(1),direction:'desc'} : {field});
      for (const k of ['limit','offset']) if (options[k] !== undefined) {
        if (!/^\d+$/.test(options[k])) throw Error('Invalid ' + k);
        q[k] = Number(options[k]);
      }
      return q;
    }
    case 'create': check(2); return {op:'create', path:a, frontmatter:json(b), ...body};
    case 'update': check(2); return {op:'update', path:a, patch:json(b), ...body, ...rev};
    case 'strategies': {
      check(1);
      if (options.apply) throw Error('strategies cannot apply changes');
      const fields=options.select===undefined ? undefined : csv(options.select);
      if (fields?.includes('')) throw Error('Empty field in --select');
      return {op:'record_merge_strategies',path:a,fields};
    }
    case 'merge':
    case 'save': {
      check(2);
      if (name==='merge' && options.apply) throw Error('merge cannot apply changes');
      if (!options.base || (options.base === '-' && b === '-'))
        throw Error('save needs --base ORIGINAL and a separate edited file');
      const base = {path:options['base-path'] ?? a, document:text(options.base)};
      const args={path:a, base, document:text(b), to:options.to, ...rev};
      if (name==='merge') return {op:'preview_merge',...args};
      const resolution=options.resolution===undefined?undefined:parse(options.resolution);
      return {op:'save', ...args, update_refs:!!options['update-refs'], resolution};
    }
    case 'delete': check(1); return {op:'delete', path:a, ...rev};
    case 'rename': check(2); return {op:'rename', from:a, to:b, update_refs:!!options['update-refs'], ...rev};
    case 'run': check(1); return json(a);
    default: throw Error('Unknown command ' + name);
  }
}

async function watch(argv, values) {
  const {interval, count, ...options} = values;
  const mode=argv[1];
  if ((argv.length>1 && !['query','base'].includes(mode)) || options.apply)
    throw Error('Expected watch, watch query or watch base without --apply');
  const positive = (value,name)=>{
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(+value)) throw Error('Invalid '+name);
    return +value;
  };
  const intervalMs = interval===undefined ? 1000 : positive(interval,'interval');
  const until = count===undefined ? Infinity : positive(count,'count');
  if (!mode && Object.keys(options).some(key=>!['native','directory','compact'].includes(key)))
    throw Error('Use watch query or watch base for view options');
  const request = mode && operation(argv.slice(1),options);
  if (mode==='base' && options.clock===undefined) delete request.clock;
  const refresh = live=>mode==='base' ? live.executeBase(request.path,request) : live.query(request);
  const done = Promise.withResolvers();
  const stop = ()=>done.resolve();
  const emit = row=>process.stdout.write(formatReply(row)+'\n');
  let emitted = 0;
  const live = await watchDirectory(values.directory,{backend:values.native?'native':'wasm',intervalMs,fileTimes:values['file-times']});
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try {
    const first = {kind:'ready',version:live.version,catalog:live.catalog};
    if (mode) first[mode] = await refresh(live);
    emit(first);
    live.onError(error=>process.stderr.write('mdbase-blood watch: '+error.message+'\n'));
    live.onChange(async batch=>{
      if (emitted>=until) return;
      emitted++;
      const row = {kind:'change',version:batch.version,events:batch.events};
      if (mode) {
        try { row[mode] = await refresh(live); }
        catch (error) { row[mode+'_error'] = error.message; }
      }
      emit(row);
      if (emitted>=until) stop();
    });
    await done.promise;
  } finally {
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
    await live.close();
  }
}

async function main() {
  const {values,positionals} = parseArgs({allowPositionals:true, options:{
    directory:{...string, short:'C', default:'.'}, help:{...boolean,short:'h'},
    native:boolean, apply:boolean, 'create-only':boolean, attachments:boolean, 'shared-files':string, compact:boolean, archive:boolean, where:string, type:string, select:string, sort:string,
    limit:string, offset:string, after:string, body:string, 'body-in-results':boolean, 'file-times':boolean, 'candidate-paths':boolean, candidates:boolean, 'group-order':string, 'update-refs':boolean, 'if-revision':string,
    'installed-by':string,adopt:string,'target-overrides':string,'preserve-seed-targets':string,
    'allow-downgrade':boolean,'assessment-digest':string,'collection-revision':string,records:string,review:string,'task-contract':string,'replace-random':string,diff:boolean,
    'if-contract-digest':string,'if-implementation-digest':string,unset:string,promote:boolean,
    base:string, 'base-path':string, to:string, resolution:string, 'property-types':string, 'row-properties':string, clock:string, timezone:string, interval:string, count:string
  }});
  if (values.help || !positionals.length) return process.stdout.write(help);
  if (positionals[0]==='watch') return watch(positionals,values);
  const engine = await loadEngine(values.native ? 'native':'wasm');
  if (positionals[0] === 'peer') {
    const {peerCommand}=await import('../lib/peer-cli.mjs');
    const result=await peerCommand(engine,positionals.slice(1),values);
    process.stdout.write(formatReply(result,values.compact?undefined:2)+'\n');
    if(result.valid===false)process.exitCode=1;
    return;
  }
  if (positionals[0] === 'history') {
    if (positionals.length!==2 || values.directory!=='.' ||
        Object.keys(values).some(k=>!['native','directory','compact','archive'].includes(k))) throw Error('Unexpected history options');
    const source = new TextDecoder('utf8',{fatal:true}).decode(readFileSync(positionals[1]==='-'?0:positionals[1]));
    const input = parse(source);
    const saved = input && (Object.hasOwn(input,'format') || Object.hasOwn(input,'entries'));
    if (!saved && (!input?.state || !Array.isArray(input.mutations))) throw Error('Expected state and mutations');
    const log = saved ? RecordHistory.replay(engine,input) : new RecordHistory(engine,input.state);
    if (!saved) log.extend(input.mutations);
    const output = values.archive ? log.archive() :
      {valid:true,verified:!!saved,version:log.version,state:log.checkpoint(),entries:log.archive().entries};
    return process.stdout.write(formatReply(output, values.compact ? undefined : 2)+'\n');
  }
  if (['migrate','restore-migration'].includes(positionals[0])) {
    const [name]=positionals;
    if (positionals.length!==1 || Object.keys(values).some(k=>!['native','directory','apply','compact','review','task-contract','replace-random','diff'].includes(k)))
      throw Error('Unexpected migration options');
    if (values.review==='-' && values['task-contract']==='-') throw Error('Only one input can use stdin');
    const flags={};
    for(const key of ['apply','diff'])if (values[key]) flags[key]=true;
    if(values['replace-random']!==undefined)flags['replace-random']=values['replace-random'];
    for(const key of ['review','task-contract'])if (values[key]!==undefined)
      flags[key]=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(readFileSync(values[key]==='-'?0:values[key]));
    const [parsed]=engine({op:'collection',operations:[{op:'migration_options',name,flags}]}).results;
    if(!parsed.valid) throw Error(parsed.message);
    const {mode,task_contract,replace_random,confirmation}=parsed.options;
    const review=confirmation?{valid:true,mode:'analyze',confirmation}:undefined;
    const {apply,...result}=openDirectory(engine,values.directory).migration({mode,review,task_contract,replace_random});
    if (result.valid && values.apply) {
      result.applied=apply();
      result.report.post_apply_validation=mode==='restore'?'restored':'passed';
    }
    if (!result.valid) process.exitCode=1;
    const output=values.diff && result.diff!==undefined ? result.diff : formatReply(result, values.compact?undefined:2)+'\n';
    return process.stdout.write(output);
  }
  if (positionals[0] === 'recover') {
    if (positionals.length!==1 || Object.keys(values).some(k=>!['native','directory','apply','compact'].includes(k)))
      throw Error('Unexpected recover options');
    const state = recoverDirectory(engine,values.directory,{apply:values.apply});
    return process.stdout.write(formatReply(state,values.compact ? undefined : 2)+'\n');
  }
  if (positionals[0] === 'replay') {
    if (positionals.length > 1 || Object.keys(values).some(k => !['native','directory'].includes(k))) throw Error('Unexpected replay options');
    return process.stdout.write(engine.replay(readFileSync(0)));
  }
  const commands = operation(positionals,values,engine);
  const {apply,...report} = openDirectory(engine,values.directory,{fileTimes:values['file-times']}).plan(commands);
  if (values.apply && report.valid) report.applied = apply();
  else if (Object.keys(report.changes).length) report.applied = [];
  const output = !Array.isArray(commands) && report.catalog.valid && !report.applied ? report.results[0] : report;
  process.stdout.write(formatReply(output, values.compact ? undefined : 2) + '\n');
  if (!report.valid) process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write('mdbase-blood: ' + error.message + '\n');
  process.exitCode = 2;
});
