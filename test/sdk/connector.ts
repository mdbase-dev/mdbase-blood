import * as sdk from '@mdbase-dev/sdk/thin-client';
import {openStdioFolder} from '../../lib/stdio.mjs';
import type {Engine} from '../../lib/index.mjs';
import type {Replica,Transport} from '../../lib/replica.mjs';
import type {ReplicaSession} from '../../lib/replica-session.mjs';
import {MemoryFileStore,openSdkHost} from '../../lib/sdk.mjs';

export async function folderTypes(path:string) {
  const local=await openStdioFolder(sdk,path,{apply:true});
  try { return await local.client.query({limit:1}); }
  finally { await local.close(); }
}

export async function typecheck(engine:Engine,peer:Replica|ReplicaSession,log:Transport) {
  const host=await openSdkHost(sdk,engine,peer,{log,online:false,files:new MemoryFileStore(),sharedFiles:new MemoryFileStore()});
  const copied:number|undefined=(await host.sync()).files?.fetched.bytes;
  void copied;
  const connector:sdk.Connector=host;
  const client=await sdk.connect({connector,app:{name:'studio',version:'1'}});
  const other:typeof client=await host.client({reconnect:false});
  const page=await client.query({limit:2});
  for(const record of page.records)await other.get(record.id);
  const seq:number=(await host.sync()).head.seq;
  await client.close();
  await other.close();
  await host.close();
  return seq;
}
