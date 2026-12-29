import {lstatSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {decodeTypePack} from './collection.mjs';
import {source, stat} from './files.mjs';

// Read a local bundle without treating the entire folder (which may also be
// a collection) as a source tree. Blood checks all portable path segments
// before we open any resource. Assessment rechecks the actual source digests.
export function loadTypePack(engine,directory) {
  const info=lstatSync(directory);
  if (info.isFile()) return decodeTypePack(engine,source(directory,64*1024*1024));
  if (!info.isDirectory()) throw Error('Expected a pack directory or JSON file');
  const root=realpathSync(directory);
  const pack='mdbase-pack.yaml', assets=Object.create(null);
  let remaining=64*1024*1024, count=0;
  function read(name) {
    if (Object.hasOwn(assets,name)) return;
    if (++count>50000) throw RangeError('Too many pack files');
    let parent=root;
    const parts=name.split('/');
    for (const component of parts.slice(0,-1)) {
      parent=join(parent,component);
      if (!lstatSync(parent).isDirectory() || stat(join(parent,'mdbase.yaml')))
        throw Error('Pack source crosses a link or collection boundary at '+name);
    }
    const text=source(join(root,name),remaining);
    remaining-=Buffer.byteLength(text);
    assets[name]=text;
  }
  read(pack);
  const {results:[manifest]}=engine({op:'collection',operations:[{op:'type_pack_sources',manifest:assets[pack]}]});
  if (!manifest?.valid) throw Error(manifest?.error?.message ?? 'Invalid type pack manifest');
  for (const path of manifest.sources) read(path);
  return {pack,assets};
}
