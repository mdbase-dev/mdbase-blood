import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import * as sdk from '@mdbase-dev/sdk/thin-client';
import {openStdioFolder} from '../../lib/stdio.mjs';

export const binary=process.env.MDBASE_DATA??resolve(import.meta.dirname,'../../build/mdbase-data');
const root=process.env.MDBASE_TEST_DIR??dirname(binary);
export function request(id,method,params=null){
  const frame=sdk.wire.clientFrame.enc({kind:'request',id,method,params});
  const data=sdk.encode(frame),wire=Buffer.alloc(data.byteLength+4);
  wire.writeUInt32BE(data.byteLength,0);
  wire.set(data,4);
  return wire;
}
export const hello=versions=>request(0,'hello',sdk.wire.helloParams.enc({versions,clientName:'pipes',clientVersion:'1'}));

export function folderFixture(t,files){
  const temp=mkdtempSync(join(root,'client-'));
  const folder=join(temp,'notes');
  const stateDir=join(temp,'state');
  const write=(name,text)=>{
    const path=join(folder,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
  };
  for(const [name,text] of Object.entries(files))write(name,text);
  const sessions=[];
  const open=async(options={})=>{
    const host=await openStdioFolder(sdk,folder,{binary,stateDir,...options});
    sessions.push(host);
    return host;
  };
  t.after(async()=>{
    try{for(const host of sessions.reverse())await host.close();}
    finally{rmSync(temp,{recursive:true,force:true});}
  });
  const args=['serve','--stdio','-C',folder,'--state-dir',stateDir];
  return {folder,stateDir,write,read:name=>readFileSync(join(folder,name),'utf8'),open,args};
}
