// Expose the original runtime's exports in their original order. Binaryen
// renames conflicts during the merge. Resolve names only from the first
// module (the runtime). Never expose Blood memory, tables or internal calls.
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import assert from 'node:assert/strict';

const [ref,merged,output,measured]=process.argv.slice(2);
const reference=new WebAssembly.Module(readFileSync(ref));
const bytes=readFileSync(merged);
const module=new WebAssembly.Module(bytes);
const api=WebAssembly.Module.exports(reference);
const nameOrder=list=>list.map(item=>JSON.stringify(item)).sort();
const imports=WebAssembly.Module.imports(reference);
assert.deepEqual(nameOrder(WebAssembly.Module.imports(module)),nameOrder(imports));
assert.ok(!imports.some(item=>item.name.startsWith('host_blood_')));
const extra=['blood_requests','blood_replies'].map(name=>({name,kind:'function'}));
const decoder=new TextDecoder('utf8',{fatal:true});
let offset=8;
function uint(){
  let result=0;
  for(let shift=0;shift<=28;shift+=7){
    const part=bytes.readUInt8(offset++);
    result+=(part&127)*2**shift;
    if(!(part&128)){
      assert.ok(result<=0xffff_ffff);
      return result;
    }
  }
  throw new Error('Invalid Wasm length');
}
function leb(n){
  const v=[];
  for(;n>=128;n>>>=7)v.push((n&127)|128);
  return Buffer.from([...v,n]);
}

function seal(out,names,entries,sectionStart,end){
  const items=names.map(({name})=>{
    const entry=entries.get(name);
    assert(entry,'Missing export '+name);
    return entry;
  });
  const section=Buffer.concat([leb(items.length),...items]);
  const data=Buffer.concat([bytes.subarray(0,sectionStart),Buffer.of(7),leb(section.length),section,bytes.subarray(end)]);
  const compiled=new WebAssembly.Module(data);
  assert.deepEqual(WebAssembly.Module.exports(compiled),names);
  assert.deepEqual(nameOrder(WebAssembly.Module.imports(compiled)),nameOrder(imports));
  writeFileSync(out+'.new',data);
  renameSync(out+'.new',out);
  console.log(out,data.byteLength,'bytes,',imports.length,'imports,',names.length,'exports');
}

let sealed=false;
while(offset<bytes.length){
  const start=offset;
  const id=bytes.readUInt8(offset++);
  const len=uint();
  const end=offset+len;
  assert.ok(end<=bytes.length);
  if(id!==7){offset=end;continue;}
  assert(!sealed);
  const n=uint();
  const entries=new Map();
  for(let i=0;i<n;i++){
    const part=offset;
    const length=uint();
    const name=decoder.decode(bytes.subarray(offset,offset+length));
    offset+=length;
    offset++; // external kind
    uint(); // index
    assert(!entries.has(name));
    entries.set(name,bytes.subarray(part,offset));
  }
  assert.equal(offset,end);
  seal(measured,[...api,...extra],entries,start,end);
  seal(output,api,entries,start,end);
  sealed=true;
}
assert.ok(sealed,'missing export section');
