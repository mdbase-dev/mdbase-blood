// Installed only in the isolated TaskNotes test checkout. The production
// repository, SDK, type packs and upstream test files stay unchanged.
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve, sep} from 'node:path';
import {onTestFinished,vi} from 'vitest';
import {stringify} from 'yaml';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {NextTaskRepository} from '../storage/next-repository';
import {empty, install} from '../../starter.mjs';
import {openStdioFolder} from '../../lib/stdio.mjs';

export {seedTask,seedRecord,taskQueryWhere} from './memory-task-fixture';

type RecordSource = {path:string,frontmatter:Record<string,unknown>,body?:string};

export async function nextTaskFixture(options:{where?: unknown}={},archive=false,config?:unknown,custom?:unknown) {
  if(archive || config || custom || Object.keys(options).some(k=>k!=='where'))
    throw new Error('This test requests a simulated protocol, catalog or connection');
  const home=mkdtempSync(resolve('tasknotes-contract-'));
  const notes=join(home,'notes');
  mkdirSync(notes);
  for(const [path,text] of Object.entries(empty))writeFileSync(join(notes,path),text);
  let close=async()=>{};
  onTestFinished(async()=>{
    try{await close();}finally{rmSync(home,{recursive:true,force:true});}
  });
  const host=await openStdioFolder(sdk,notes,{
    binary:resolve('folder-host'),apply:true,stateDir:join(home,'state'),timezone:'UTC',
  });
  close=host.close;
  const {client}=host;
  await install(client);
  const accountId=crypto.randomUUID();
  const app=new NextTaskRepository(client,'Native test tasks',accountId,{clientOwnership:'borrowed'});
  close=async()=>{try{await app.dispose();}finally{await host.close();}};

  // The test fixture's seed helpers are synchronous. Model an outside
  // writer, then request a single scan at the next async read boundary.
  // No synthetic query evaluator, Base rows, task IDs or catalog answers.
  const outside=new Map<string,RecordSource>();
  let dirty=false;
  const write=(name:string,text:string)=>{
    const path=resolve(notes,name);
    if(!path.startsWith(notes+sep))throw Error('Unsafe test path');
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
    dirty=true;
  };
  const replica={
    seed(row:RecordSource){
      const key=row.path;
      const source='---\n'+stringify(row.frontmatter,{lineWidth:0})+'---\n'+(row.body??'');
      write(key,source);
      outside.set(key,row);
      // The test passes this opaque handle back only to editElsewhere.
      return {id:key,path:key};
    },
    editElsewhere(id:string,{body}:{body:string}){
      const prior=outside.get(id);
      if(!prior)throw Error('Missing outside file');
      replica.seed({...prior,body});
    },
    seedBaseView(path:string,text:string){write(path,text);},
  };
  let lastDate:number|undefined;
  const clock=join(home,'fixture-date');
  function syncDate(){
    const now=vi.getMockedSystemTime()?.getTime();
    if(now===lastDate)return;
    if(now===undefined)rmSync(clock,{force:true});
    else writeFileSync(clock,String(now));
    lastDate=now;
  }
  const barriers=new Set(['initialize','refresh','search','stats']);
  const repository=new Proxy(app,{
    get(target,name){
      const value=Reflect.get(target,name);
      if(typeof value!=='function')return value;
      syncDate();

      if(dirty && barriers.has(String(name)))return async (...args:unknown[])=>{
        await host.refresh();
        dirty=false;
        return value.apply(target,args);
      };
      return value.bind(target);
    },
  });
  // Some upstream setup code adds an entry to the returned description.
  // The SDK always reads the real installed definitions from the folder.
  const catalog=await client.describe();
  return {client,accountId,catalog,repository,replica,close:()=>app.dispose()};
}

export function seedTaskView(replica:{seedBaseView:(path:string,text:string)=>void},
    {path='views/tasks.base',name='Tasks',columns=['file.path']}={}) {
  replica.seedBaseView(path,stringify({
    filters:{and:['file.hasTag("task")']},
    views:[{type:'table',name,order:columns}],
  }));
}
