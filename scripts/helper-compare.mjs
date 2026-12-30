// Run identical public JS calls twice using the published package's own
// loader. Also compare its wire values with the native Blood replay.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import * as api from '../.reference/helpers/package/dist/index.js';
import { nativeEngine } from '../lib/node.mjs';

const file = process.argv.includes('--dev') ? 'build/dev' : 'build/mdbase';
const native = nativeEngine(file);
const current=process.env.MDBASE_HELPERS_CURRENT==='1';
const rust = readFileSync(current?'build/connect-helpers.wasm':'.reference/helpers/package/wasm/mdbase-core.wasm');
const helperFile=process.argv.includes('--dev')?'build/helpers-dev.wasm':'build/current-helpers.wasm';
const blood = readFileSync(current?helperFile:file+'.wasm');
const rustModule = await WebAssembly.compile(rust);
const bloodModule = await WebAssembly.compile(blood);
assert.deepEqual(WebAssembly.Module.imports(bloodModule), []);
await api.init({wasm:rustModule});

function invoke(name, input) {
  switch (name) {
    case 'info': return api.info();
    case 'contract_digest': return api.contractDigest(input);
    case 'implementation_digest': return api.implementationDigest(input);
    case 'load_catalog': return api.loadCatalog(input.resources);
    case 'validate_record': return api.validateRecord(input);
    case 'validate_schema': return api.validateSchema(input);
    case 'check_query': return api.checkQuery(input.query,input.resources);
    case 'load_pack': return api.loadPack(input);
    case 'parse_lock': return api.parseLock(input.source);
    case 'assess_type_pack':
    case 'apply_type_pack': {
      const {manifest,sources,options,resources,expected_digest} = input;
      const arg = {pack:{manifest,sources},resources,options,expectedDigest:expected_digest};
      return name === 'assess_type_pack' ? api.assessTypePack(arg) : api.applyTypePack(arg);
    }
    case 'assess_collection_resources': return api.assessCollectionResources(input);
    case 'apply_collection_resources': {
      const {expected_digest:expectedDigest,...rest} = input;
      return api.applyCollectionResources({...rest,expectedDigest});
    }
    default: throw Error(name);
  }
}

async function call({name,input}) {
  try {
    return {ok:await invoke(name,input)};
  } catch (err) {
    if (!(err instanceof api.MdbaseError)) throw err;
    const {code,message,location,details} = err;
    return {error:JSON.parse(JSON.stringify({code,message,location,details}))};
  }
}

export {api};
export const request = (name,input={}) => ({op:current?'helper_current':'helper',name,input});
// Verify that the source and archive really exercise different releases.
assert.deepEqual((await api.info()).sem,current?[1,4]:[1,3]);
export async function compare(section,cases) {
  await api.init({wasm:rustModule});
  const expected = [];
  for (const test of cases) expected.push(await call(test));
  await api.init({wasm:bloodModule});
  const report = [], counts = {};
  let rejected = 0, different = 0;
  for (let base=0; base<cases.length; base+=128) {
    const group = cases.slice(base,base+128);
    const values = native.batch(group);
    for (const [i,test] of group.entries()) {
      const ref = expected[base+i], result = await call(test);
      counts[test.name] = (counts[test.name]||0)+1;
      if (ref.error) rejected++;
      if (!isDeepStrictEqual(result,ref) || !isDeepStrictEqual(values[i],ref)) {
        different++;
        if (report.length < 128) report.push({index:base+i,test,ref,result,
          ...(!isDeepStrictEqual(values[i],result) && {native:values[i]})});
      }
    }
  }
  const output = 'build/helper-'+(current?'current-':'')+section+'-diffs.json';
  writeFileSync(output,JSON.stringify(report,null,2)+'\n');
  console.log((current?'current':'npm')+' helpers ('+section+'), '+(cases.length-different)+'/'+cases.length+
    ' exact, '+rejected+' expected errors, '+JSON.stringify(counts));
  await api.init({wasm:rustModule});
  if (different) throw Error(different+' helper differences, see '+output);
}
