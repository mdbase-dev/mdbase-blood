// Exercise the published entrypoint from an offline npm install. Leave
// binary unset so imports and the spawned host must use the same package.
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as sdk from '@mdbase-dev/sdk/thin-client';

const root=resolve(import.meta.dirname,'../..');
const {name,version}=JSON.parse(readFileSync(join(root,'package.json')));
const tarball=join(root,'build',name+'-'+version+'.tgz');

test('installed SDK connector commits and reopens with its own binary', {timeout:60000}, async t=>{
  const app=mkdtempSync(join(root,'build','sdk-app-'));
  t.after(()=>rmSync(app,{recursive:true,force:true}));
  writeFileSync(join(app,'package.json'),'{"private":true,"type":"module"}');
  execFileSync('npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund','--no-package-lock',tarball],
    {cwd:app,timeout:30000});
  const entry=join(app,'session.mjs');
  writeFileSync(entry,"export {openStdioFolder} from 'mdbase-blood/stdio';\n"+
    "export const location=import.meta.resolve('mdbase-blood/stdio');\n");
  const {openStdioFolder,location}=await import(pathToFileURL(entry));
  assert.equal(realpathSync(fileURLToPath(location)),realpathSync(join(app,'node_modules',name,'lib','stdio.mjs')));
  const folder=join(app,'notes'),stateDir=join(app,'profile');
  mkdirSync(folder);
  writeFileSync(join(folder,'mdbase.yaml'),'spec_version: "0.3.0"\n');
  writeFileSync(join(folder,'A.md'),'---\nrank: 1\n---\nSome text.\n');
  let after;
  const first=await openStdioFolder(sdk,folder,{stateDir,threads:2,apply:true});
  try {
    const prior=await first.client.get({path:'A.md'});
    const write=await first.client.update(prior,{ifRevision:prior.revision,patch:{rank:2}});
    [after]=(await write.published).records;
    assert.equal(after.id,prior.id);
    assert.notEqual(after.revision,prior.revision);
    assert.equal(after.revision,sdk.revisionOf(readFileSync(join(folder,'A.md'),'utf8')));
  } finally { await first.close(); }
  const second=await openStdioFolder(sdk,folder,{stateDir,threads:1});
  try {
    const page=await second.client.query({where:'rank == 2'},{include:{body:true}});
    assert.equal(page.records.length,1);
    assert.equal(page.records[0].body,'Some text.\n');
    assert.equal(page.records[0].id,after.id);
    assert.equal(page.records[0].revision,after.revision);
  } finally { await second.close(); }
});
