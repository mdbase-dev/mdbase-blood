// Browser-only persistence. A single readwrite transaction checks the
// collection identity and version, writes changed files and advances the
// head. All engine work finishes before opening this transaction.
export class BrowserStoreError extends Error {
  constructor(code,message) {
    super(message);
    this.name='BrowserStoreError';
    this.code=code;
  }
}
const problem=(code,message)=>new BrowserStoreError(code,message);
const stale=()=>problem('concurrent_modification',
  'Another tab changed this collection. Copy your edits, then reopen the saved collection.');
const missing=()=>problem('not_found','This saved collection is no longer available.');
const blocked=()=>problem('unavailable','This browser cannot open local storage. You can still export JSON.');

export function savedName(value) {
  if(typeof value!=='string'||!value.trim()||value.length>120||!value.isWellFormed()||/[\0-\x1f\x7f]/.test(value))
    throw TypeError('Enter a name of 1 to 120 characters.');
  return value.trim();
}

function connect(database,namespace) {
  if(typeof database!=='string'||!database||database.length>128)throw TypeError('Expected a database name');
  return new Promise((resolve,reject)=>{
    let req;
    try { req=globalThis.indexedDB.open(namespace+'/'+database,1); }
    catch { reject(blocked()); return; }
    let waiting=true;
    req.onupgradeneeded=()=>{
      const db=req.result;
      db.createObjectStore('collections',{keyPath:'name'});
      const docs=db.createObjectStore('files',{keyPath:['id','path']});
      docs.createIndex('collection','id');
    };
    req.onerror=()=>reject(req.error??blocked());
    req.onblocked=()=>{waiting=false;reject(blocked());};
    req.onsuccess=()=>{
      const db=req.result;
      if(!waiting){ db.close();return; }
      db.onversionchange=()=>db.close();
      resolve(db);
    };
  });
}

// Enqueue subsequent requests synchronously in onsuccess. No Promise
// callbacks may outlive a transaction and accidentally start another one.
function run(db,write,work) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(['collections','files'],write?'readwrite':'readonly',
      write?{durability:'strict'}:undefined);
    let error,value;
    tx.oncomplete=()=>resolve(value);
    tx.onabort=()=>reject(error??tx.error??problem('aborted','The browser cancelled this change.'));
    function guard(fn) {
      return event=>{
        try { fn(event); }
        catch(e) { error=e;tx.abort(); }
      };
    }
    function read(request,fn) {request.onsuccess=guard(()=>fn(request.result));}
    const finish=x=>{value=x;};
    guard(()=>work(tx.objectStore('collections'),tx.objectStore('files'),read,finish))();
  });
}

function check(head,expected) {
  if(!head || head.id!==expected.id || head.version!==expected.version)throw stale();
}

export async function openDatabase(name='library',namespace='mdbase-blood') {
  const db=await connect(name,namespace);
  return {
    has(name) {
      return run(db,false,(heads,_files,read,done)=>read(heads.count(name),count=>done(count!==0)));
    },
    list() {
      return run(db,false,(heads,_files,read,done)=>read(heads.getAll(),done));
    },
    load(name) {
      return run(db,false,(heads,files,read,done)=>{
        read(heads.get(name),head=>{
          if(!head)throw missing();
          read(files.index('collection').getAll(head.id),rows=>done({head,rows}));
        });
      });
    },
    publish(expected,head,rows,removed) {
      return run(db,true,(heads,files,read,done)=>{
        read(heads.get(head.name),old=>{
          if(expected)check(old,expected);
          else if(old)throw problem('already_exists','A saved collection already uses this name. Choose another name.');
          for(const path of removed)files.delete([head.id,path]);
          for(const row of rows)files.put(row);
          heads.put(head);
          done(head);
        });
      });
    },
    remove(expected) {return this.removeMany([expected]);},
    removeMany(expected) {
      return run(db,true,(heads,files,read)=>{
        for(const prior of expected)read(heads.get(prior.name),head=>{
          check(head,prior);
          // Strings sort before nested arrays in IndexedDB's key order.
          files.delete(IDBKeyRange.bound([head.id],[head.id,[]]));
          heads.delete(head.name);
        });
      });
    },
    close(){db.close();},
  };
}
