import {linkSync, mkdirSync, readFileSync, realpathSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {acquireHost, ensureDirectory, failure, publish, unsafe} from './host-lock.mjs';
import {stat} from './files.mjs';

const guide=new URL('../templates/mdbase/README.md',import.meta.url);

function ensureFile(path) {
  const f=stat(path);
  if(f && (!f.isFile() || f.nlink!==1))throw unsafe(path);
  return !!f;
}

function createOnly(dir,name,data) {
  const path=join(dir,name);
  if(ensureFile(path))return false;
  let created=false;
  publish(dir,data,temp=>{
    try { linkSync(temp,path); created=true; }
    catch(e) { if(e.code!=='EEXIST' || !ensureFile(path))throw e; }
    return false;
  },0o666);
  return created;
}

// The layout is installed only on first creation. Existing collections
// retain their own metadata folders and all user files including the guide.
export function hostRoot(engine,directory,init,options={}) {
  if(typeof directory!=='string'||!directory)throw failure('invalid_input','Expected a path','Pass the collection directory.');
  const path=resolve(directory);
  if(init)mkdirSync(path,{recursive:true});
  if(stat(path)?.isSymbolicLink())throw unsafe(path);
  const config=join(path,'mdbase.yaml');
  if(!ensureFile(config) && !init)throw failure('not_a_collection',
    path+' is not an mdbase collection (no mdbase.yaml)',
    'Create one with `Collection::init('+JSON.stringify(path)+')`, or point at a folder that has an `mdbase.yaml`.');
  const root=realpathSync(path);
  const lease=acquireHost(root,options.takeOver===true);
  try {
    if(init && !ensureFile(config)) {
      const detected=Intl.DateTimeFormat().resolvedOptions().timeZone;
      const reply=engine({op:'local_config',name:init.name,timezone:init.timezone,detected});
      if(!reply.valid)throw failure('io','Expected an IANA time zone','Use a named time zone or UTC.');
      const meta=join(root,'_mdbase');
      ensureDirectory(meta,0o777);
      ensureFile(join(meta,'README.md'));
      lease.check();
      if(createOnly(root,'mdbase.yaml',reply.source))createOnly(meta,'README.md',readFileSync(guide));
    }
    lease.check();
    return {...lease,root};
  } catch(e) {
    lease.close();
    throw e;
  }
}
