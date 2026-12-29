import {openSession} from './native-session.mjs';
import {assertOk,openWasmSession} from './session.mjs';
import {queryPages} from './collection.mjs';
import {QueryTable} from './query-table.mjs';

// No session or database handle escapes this class. Every command is
// serialized, including the gap between selecting and hydrating a page.
// A failed cache refresh must never turn a committed edit into a retry.
class IndexedSession {
  #session;
  #index;
  #table;
  #tail=Promise.resolve();
  #closing;
  #stats={rebuilds:0,patches:0,projected:0,queries:0,hydrated:0,fallbacks:0,invalidations:0,
    last:null,problem:null};
  constructor(session,index){
    this.#session=session;
    this.#index=index;
  }
  get version(){return this.#session.version;}
  get catalog(){return this.#session.catalog;}
  stats(){
    return {...this.#stats,version:this.version,indexedVersion:this.#table?.version??null,
      generation:this.#table?.generation??null,records:this.#table?.count??0,bytes:this.#table?.bytes??0,fields:[...this.#table?.fields??[]]};
  }

  #enqueue(fn){
    if(this.#closing)return Promise.reject(Error('Indexed session is closed'));
    const task=this.#tail.then(fn);
    this.#tail=task.catch(()=>{});
    return task;
  }
  #discard(error){
    const table=this.#table;
    this.#table=undefined;
    if(error){
      this.#stats.invalidations++;
      this.#stats.problem=error.message??String(error);
    }
    table?.close();
  }
  async #refresh(paths){
    const manifest=await this.#session.indexManifest(this.#index);
    if(paths&&this.#table?.generation===manifest.generation&&paths.length<=65536&&
      !paths.some(p=>p.endsWith('/mdbase.yaml'))){
      this.#stats.projected+=await this.#table.load(this.#session,this.#index,manifest,paths);
      this.#stats.patches++;
    }else{
      this.#discard();
      this.#table=new QueryTable(manifest);
      this.#stats.projected+=await this.#table.load(this.#session,this.#index,manifest);
      this.#stats.rebuilds++;
    }
    this.#stats.problem=null;
  }
  rebuild(){
    return this.#enqueue(async()=>{
      try{await this.#refresh();return this.stats();}
      catch(error){this.#discard(error);throw error;}
    });
  }

  #write(method,input,options){
    const [op,opts]=structuredClone([input,options]);
    return this.#enqueue(async()=>{
      const before=this.version;
      const result=await this.#session[method](op,opts);
      if(before!==this.version){
        const changes=method==='run'?result.changes:op;
        const paths=this.#table?.version===before&&changes?
          [...new Set([...Object.keys(changes),...Object.keys(opts?.mtimes??{})])]:undefined;
        try{await this.#refresh(paths);}
        catch(error){this.#discard(error);}
      }
      return result;
    });
  }
  sync(changes,options){return this.#write('sync',changes,options);}
  observe(changes,options){return this.#write('observe',changes,options);}
  run(operations,options){return this.#write('run',operations,options);}
  async execute(operation,options){
    const result=await this.run(operation,options);
    assertOk(result,operation.op);
    return result.results[0];
  }
  create(path,frontmatter,body=''){return this.execute({op:'create',path,frontmatter,body});}
  update(path,patch,options={}){return this.execute({...options,op:'update',path,patch});}
  save(path,base,document,options={}){
    return this.execute({...options,op:'save',path,base:{path:base.path,document:base.document,revision:base.revision},document});
  }
  rename(from,to,options={}){return this.execute({...options,op:'rename',from,to});}
  delete(path,options={}){return this.execute({...options,op:'delete',path});}

  #read(method,...args){
    const copy=structuredClone(args);
    return this.#enqueue(()=>this.#session[method](...copy));
  }
  read(path){return this.#read('read',path);}
  snapshot(){return this.#read('snapshot');}
  snapshotWithTimes(){return this.#read('snapshotWithTimes');}
  plan(operations,options){return this.#read('plan',operations,options);}
  page(query={},after){return this.#read('page',query,after);}
  pages(query={}){return queryPages(this,query);}
  explain(query={}){return this.#read('explain',query);}
  profile(query={}){return this.#read('profile',query);}
  indexManifest(options=this.#index){return this.#read('indexManifest',options);}
  indexRows(options=this.#index){return this.#read('indexRows',options);}
  indexKeys(entries,limit){return this.#read('indexKeys',entries,limit);}
  executeBase(path,options){return this.#read('executeBase',path,options);}
  explainBase(path,options){return this.#read('explainBase',path,options);}

  async #lookup(query,explain){
    if(this.#table?.version!==this.version)return {reason:'unavailable'};
    const plan=await this.#session.execute({op:'index_plan',query,index:this.#index});
    if(!plan.supported)return {reason:plan.reason};
    const result=this.#table.select(plan,explain);
    if(explain||result.reason)return result;
    const {count,paths}=result;
    const {rows}=paths.length?await this.#session.execute({op:'index_select',query,paths}):{rows:[]};
    if(rows.length!==paths.length||rows.some((row,i)=>row.path!==paths[i]))throw Error('Stale index projection');
    return {valid:true,results:rows,paths,meta:{total_count:count,has_more:plan.offset+paths.length<count},
      diagnostics:[],body_returned:plan.include_body&&paths.length>0};
  }
  explainIndex(input={}){
    const query=structuredClone(input);
    return this.#enqueue(async()=>{
      const plan=await this.#lookup(query,true);
      return plan.reason?{supported:false,reason:plan.reason}:plan;
    });
  }
  query(input={}){
    const query=structuredClone(input);
    return this.#enqueue(async()=>{
      let answer;
      try{answer=await this.#lookup(query,false);}
      catch(error){
        // An invalid logical query should produce the normal query error.
        if(error.cause?.results?.[0]?.error&&error.cause.results[0].error.code!=='stale_index')
          return this.#session.query(query);
        this.#discard(error);
        answer={reason:'unavailable'};
      }
      if(answer.reason){
        this.#stats.last=answer.reason;
        this.#stats.fallbacks++;
        return this.#session.query(query);
      }
      this.#stats.queries++;
      this.#stats.hydrated+=answer.paths.length;
      this.#stats.last='sqlite';
      return answer;
    });
  }
  close(){
    return this.#closing??=this.#tail.then(async()=>{
      try{this.#discard();}finally{await this.#session.close();}
    });
  }
  async [Symbol.asyncDispose](){await this.close();}
}

export async function openIndexedSession(files={},options={}){
  const {index={},wasm,...settings}=options;
  if(wasm&&settings.backend==='native')throw new TypeError('Unexpected Wasm source for native session');
  const spec=structuredClone(index);
  const session=wasm?await openWasmSession(wasm,files,settings):await openSession(files,settings);
  const db=new IndexedSession(session,spec);
  try{await db.rebuild();return db;}
  catch(error){await db.close();throw error;}
}
