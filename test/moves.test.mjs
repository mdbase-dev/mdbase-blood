import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';

const dev = !!process.env.MDBASE_DEV;
const engines = {native:nativeEngine(dev?'build/dev':'build/mdbase')};
if (!dev) engines.wasm = await wasmEngine(readFileSync('build/mdbase.wasm'));
const steps = n=>Array.from({length:n},(_,i)=>String(i).padStart(5,'0'));

for (const [name,engine] of Object.entries(engines)) {
  test(name+' pairs 10,000 identical notes in path order',()=>{
    const keys = steps(10000);
    const observed = prefix=>keys.map(key=>({path:prefix+'/'+key+'.md',content:''}));
    const {moves,deleted,created} = engine({op:'detect_moves',disappeared:observed('old').reverse(),appeared:observed('new')});
    assert.equal(created.length+deleted.length,0);
    assert.equal(moves.length,keys.length);
    for (const [i,key] of keys.entries())
      assert.deepEqual(moves[i],{from:'old/'+key+'.md',to:'new/'+key+'.md'});
  });
  test(name+' ignores Unicode whitespace in line similarity and revisits a stale candidate',()=>{
    const item = (path,body)=>({path,content:'---\nid: same\n---\n'+body});
    const result = engine({
      op:'detect_moves',id_field:'id',
      disappeared:[item('b.md',''),item('a.md','\u2003\u3000'),item('c.md','a\nb\nc\nd'),item('d.md','a\nb\nc')],
      appeared:[item('x.md',''),item('y.md','a\nb\nc\nd\ne'),item('z.md','a\nb\nf')],
    });
    assert.deepEqual(result,{
      created:[],deleted:['b.md'],moves:[
        {from:'a.md',to:'x.md'},{from:'c.md',to:'y.md'},{from:'d.md',to:'z.md'}
      ]
    });
  });
}
