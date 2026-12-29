// Disposable, private to one serialized resident session. No Markdown or
// JavaScript numeric conversion enters SQLite. Blood owns the key encoding,
// expression semantics, SQL and final row projection.
import {DatabaseSync} from 'node:sqlite';

const blob = text => Buffer.from(text,'utf8');
const bytes = hex => Buffer.from(hex,'hex');
function packed(cell){
  if(cell.error==='too_wide')return null;
  const value=Buffer.allocUnsafe(1+cell.key.length/2);
  value[0]=cell.kind;
  if(value.write(cell.key,1,'hex')!==value.length-1)throw Error('Malformed index atom');
  return value;
}

export class QueryTable {
  #db;
  #cache=new Map();
  #insert;
  #member;
  #drop;
  #recorded;
  #indexed=false;
  constructor(manifest){
    const columns=manifest.columns.map((_,i)=>'k'+i);
    if(columns.length>16||manifest.version!==2||manifest.projection_version!==5)
      throw Error('Unknown projection format');
    this.generation=manifest.generation;
    this.fields=manifest.columns.map(c=>c.name);
    this.version=undefined;
    this.count=0;
    this.#db=new DatabaseSync(':memory:',{allowExtension:false,enableForeignKeyConstraints:true});
    try{
      const fields=columns.map(c=>', '+c+' BLOB').join('');
      this.#db.exec('CREATE TABLE records(path BLOB PRIMARY KEY,mtime BLOB NOT NULL,body BLOB'+fields+') WITHOUT ROWID;'+
        'CREATE TABLE record_types(path BLOB NOT NULL REFERENCES records(path) ON DELETE CASCADE,'+
        'name BLOB NOT NULL,PRIMARY KEY(path,name)) WITHOUT ROWID');
      const slots=Array(3+columns.length).fill('?').join(',');
      this.#insert=this.#db.prepare('INSERT INTO records VALUES ('+slots+')');
      this.#member=this.#db.prepare('INSERT INTO record_types VALUES (?,?)');
      this.#drop=this.#db.prepare('DELETE FROM records WHERE path=?');
      this.#recorded=this.#db.prepare('SELECT count(*) AS n FROM records');
    }catch(error){this.close();throw error;}
  }

  #createIndexes(){
    this.#db.exec('CREATE INDEX missing_body ON records(path) WHERE body IS NULL');
    for(const col of ['mtime',...this.fields.map((_,i)=>'k'+i)])
      this.#db.exec('CREATE INDEX by_'+col+' ON records('+col+',path)');
  }

  async load(db,index,manifest,paths){
    if(this.generation!==manifest.generation)throw Error('Stale metadata generation');
    const version=db.version;
    const options={...index,generation:this.generation,limit:256,paths};
    const subset=paths&&new Set(paths);
    const expected=paths?.length??manifest.records;
    let loaded=0,consumed=0,removed=0;
    // Only this session can see the connection, including during projection.
    this.#db.exec('BEGIN');
    try{
      if(paths)for(const path of paths)removed+=this.#drop.run(blob(path)).changes;
      for(let offset=0;offset!==null && consumed<expected;){
        const batch=await db.indexRows({...options,offset});
        if(batch.generation!==this.generation||batch.records!==manifest.records)
          throw Error('Projection changed during indexing');
        for(const path of batch.absent)if(!subset?.delete(path))throw Error('Unexpected missing path');
        for(const row of batch.rows){
          if(subset&&!subset.delete(row.path))throw Error('Unexpected projected path');
          if(row.fields.length!==this.fields.length)throw Error('Unexpected column count');
          const path=blob(row.path);
          const body=typeof row.body==='string'?blob(row.body):null;
          this.#insert.run(path,packed(row.mtime),body,...row.fields.map(packed));
          for(const type of row.types)this.#member.run(path,blob(type));
          loaded++;
        }
        consumed+=batch.rows.length+batch.absent.length;
        offset=batch.next_offset;
        if(offset!==null&&(offset!==consumed||batch.rows.length+batch.absent.length===0))
          throw Error('Non-monotone projection offset');
      }
      const count=paths?this.count-removed+loaded:this.#recorded.get().n;
      if(subset?.size||consumed!==expected||version!==db.version||count!==manifest.records)
        throw Error('Incomplete projection');
      if(!this.#indexed)this.#createIndexes();
      this.#db.exec('COMMIT');
      this.#indexed=true;
      this.version=version;
      this.count=manifest.records;
      return loaded;
    }catch(error){
      try{this.#db.exec('ROLLBACK');}catch{}
      throw error;
    }
  }

  #statement(sql){
    let statement=this.#cache.get(sql);
    if(!statement){
      if(this.#cache.size>=64)this.#cache.delete(this.#cache.keys().next().value);
      statement=this.#db.prepare(sql);
      this.#cache.set(sql,statement);
    }
    return statement;
  }

  select(plan,explain=false){
    if(this.generation!==plan.generation)throw Error('Query generation changed');
    const domain=plan.domain.map(bytes);
    const args=plan.parameters.map(bytes).concat(domain);
    if(plan.check_sql&&this.#statement(plan.check_sql).get(...domain))return {reason:'coverage'};
    const page=[...args,plan.limit,plan.offset];
    if(explain){
      const describe=(sql,params)=>this.#statement('EXPLAIN QUERY PLAN '+sql).all(...params).map(r=>r.detail);
      return {supported:true,columns:plan.used.map(slot=>slot==='body'?slot:this.fields[Number(slot.slice(1))]),
        check:plan.check_sql?describe(plan.check_sql,domain):[],
        count:describe(plan.count_sql,args),window:describe(plan.window_sql,page)};
    }
    const count=this.#statement(plan.count_sql).get(...args).n;
    const length=Math.min(plan.limit,Math.max(0,count-plan.offset));
    if(length>4096)return {reason:'window'};
    const paths=length?this.#statement(plan.window_sql).all(...page).map(row=>Buffer.from(row.path).toString('utf8')):[];
    if(paths.length!==length||count>this.count)throw Error('Invalid index window');
    return {count,paths};
  }
  get bytes(){
    return this.#statement('PRAGMA page_size').get().page_size*
      this.#statement('PRAGMA page_count').get().page_count;
  }
  close(){
    this.#cache.clear();
    this.#db.close();
  }
}
