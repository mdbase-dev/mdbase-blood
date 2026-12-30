import {openDatabase,BrowserStoreError} from './browser-idb.mjs';

async function verify(key,bytes){
  const raw=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const expected='sha256:'+Array.from(raw,b=>b.toString(16).padStart(2,'0')).join('');
  if(expected!==key)throw new BrowserStoreError('content_mismatch','The attachment does not match its revision');
}

// A separate namespace for byte objects. Each is one immutable database
// entry, independent of any tab's optimistic replica generation.
export async function openBrowserFiles({database='offline'}={}){
  const db=await openDatabase(database,'mdbase-blood/attachments');
  async function get(key){
    let doc;
    try{doc=await db.load(key);}
    catch(error){if(error.code==='not_found')return;throw error;}
    if(doc.head.id!==key||doc.rows.length!==1||doc.rows[0].path!=='bytes'||
       !(doc.rows[0].bytes instanceof Uint8Array))throw new BrowserStoreError('invalid_file','Cannot read the local attachment');
    const bytes=doc.rows[0].bytes;
    await verify(key,bytes);
    return bytes;
  }
  return {
    has:key=>db.has(key),
    get,
    async put(key,source){
      const bytes=new Uint8Array(source);
      await verify(key,bytes);
      try{
        await db.publish(undefined,{id:key,name:key,version:1},[{id:key,path:'bytes',bytes}],[]);
      }catch(error){
        if(error.code!=='already_exists'||!await get(key))throw error;
      }
    },
    close(){db.close();},
  };
}
