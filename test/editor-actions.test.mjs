import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';

const executable=process.env.MDBASE_DEV?'build/dev':'build/mdbase';
const engines={native:nativeEngine(executable),wasm:await wasmEngine(readFileSync(executable+'.wasm'))};
const body='# Straße\r\n\r\n`Ada Lovelace` and [[Ada Lovelace|Bio]].\r\n![](img/book.png "title") #lab/math\r\n\r\nÆ, ADA Lovelace took notes.\r\n';
const files={
  'Archive/A.md':'---\r\ntags: [lab]\r\n---\r\n'+body,
  'Author.md':'# Ada Lovelace\n\nAlso Ada Lovelace.',
  'B.md':'---\nalias: UNIQUE_FIELD\n---\nLÖWE Cup. #lab\n',
  'Views.base':'views:\n  - name: Notes\n    type: table\n',
};
const routes={records:{'Archive/A.md':'Next/Day/A.md'},attachments:{'Archive/img/book.png':'Art/book.png'}};
const editor=(action,args={})=>({op:'editor',action,files,...args});
const sub=(text,a,b)=>Buffer.from(text).subarray(a,b).toString();
for(const [name,engine] of Object.entries(engines)){
  test(name+' editor matches original UTF-8 spans including expansions and CRLF',()=>{
    const find=args=>engine(editor('find',{source:body,...args}));
    assert.deepEqual(find({word:'STRASSE'}),{valid:true,match:{start:2,end:9,text:'Straße'}});
    assert.equal(find({word:'strasse',ascii:true}).match,null);
    const offset=Buffer.byteLength(body.slice(0,body.lastIndexOf('ADA')));
    assert.equal(find({word:'ada',ascii:true,from:offset}).match.start,offset);
    assert.equal(find({word:'ada',ascii:true,from:offset+1}).match,null);
    assert.equal(find({source:'ß',word:'s'}).match,null);
    const raw=engine(editor('mentioned',{source:body,terms:['Ada','Ada Lovelace']}));
    assert.deepEqual(raw.match,{start:offset,end:offset+12,text:'ADA Lovelace'});
    const mentions=engine(editor('mentions',{terms:['Ada Lovelace','ADA'],path:'Author.md'}));
    assert.equal(mentions.hits.length,1);
    const [hit]=mentions.hits;
    assert.equal(hit.path,'Archive/A.md');
    assert.equal(sub(body,hit.start,hit.end),'ADA Lovelace');
    assert.equal(sub(hit.line,hit.a,hit.b),hit.text);
    assert.equal(hit.start,offset);
  });
  test(name+' editor searches bodies, groups tags, and discovers view names',()=>{
    const found=engine(editor('search',{terms:['STRASSE','LOVELACE']}));
    assert.deepEqual(found.hits.map(x=>x.text),['Straße']);
    assert.deepEqual(engine(editor('search',{terms:['unique_field']})).hits,[]);
    assert.equal(engine(editor('search',{terms:['LöWe','cup']})).hits[0].path,'B.md');
    assert.deepEqual(engine(editor('search',{terms:['Ada'],limit:0})).hits,[]);
    assert.deepEqual(engine(editor('tags')).tags,[
      {tag:'lab',paths:['Archive/A.md','B.md']},{tag:'lab/math',paths:['Archive/A.md']}]);
    assert.deepEqual(engine(editor('views')).views,[{path:'Views.base',views:['Notes']}]);
  });
  test(name+' definition editing preserves surrounding bytes and fails on invalid source',()=>{
    const source="---\r\nname: 'task' # retain\r\nversion: 1\r\n---\r\n# Main\r\n";
    const change=(s,input)=>engine({op:'editor',action:'definition',source:s,...input});
    assert.deepEqual(change(source).fields,{name:'task',version:1});
    assert.equal(change(source,{key:'version',value:2}).source,source.replace('version: 1','version: 2'));
    assert.equal(change('---\nbroken: [\n---\n',{key:'version',value:1}).valid,false);
    assert.equal(change('plain',{key:'name',value:'task'}).valid,false);
  });
  test(name+' relinking previews only, and edits just real links',()=>{
    const next=engine(editor('relinks',routes));
    assert.equal(next.valid,true);
    assert.deepEqual(next.bodies,{'Next/Day/A.md':body.replace('img/book.png','../../Art/book.png')});
    const source='[a](data/a.png)\n[b](data/b.png)\n`[a](data/a.png)`\n';
    const both=engine(editor('relinks',{files:{'z.md':source},attachments:{'data/a.png':'data/b.png','data/b.png':'data/c.png'}}));
    assert.equal(both.bodies['z.md'],'[a](data/b.png)\n[b](data/c.png)\n`[a](data/a.png)`\n');
    assert.equal(engine(editor('relinks',{records:{'B.md':'same.md','Archive/A.md':'same.md'}})).valid,false);
    assert.equal(engine(editor('relinks',{records:{'B.md':'../bad.md'}})).valid,false);
  });
  test(name+' editor rejects malformed requests',()=>{
    for(const req of [
      editor('search',{terms:['x',1]}),editor('search',{terms:['x'],limit:-1}),
      editor('search',{terms:[' ']}),editor('mentioned',{terms:[]}),
      editor('find',{source:'x',word:'x',from:-1}),editor('relinks',{records:{'gone.md':'new.md'}}),
      editor('mentions',{terms:['x'],path:'../bad'}),editor('tags',{files:{'bad.md':false}}),
    ])assert.equal(engine(req).valid,false,JSON.stringify(req));
  });
}
test('native search, mentions, tags and attachment routes use read-only snapshots',()=>{
  const root=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','editor-actions-'));
  try{
    mkdirSync(join(root,'Archive'));
    for(const [path,text] of Object.entries(files))writeFileSync(join(root,path),text);
    const expect=(args,code=0)=>{
      const child=spawnSync(executable,['-C',root,...args],{encoding:'utf8',input:JSON.stringify(routes)});
      assert.equal(child.status,code,child.stderr||child.stdout);
      if(!code)return JSON.parse(child.stdout);
    };
    for(const [args,op] of [
      [['search','LÖWE','cup','--limit','5'],editor('search',{terms:['LÖWE','cup'],limit:5})],
      [['mentions','Ada Lovelace','--except','Author.md'],editor('mentions',{path:'Author.md',terms:['Ada Lovelace']})],
      [['tags'],editor('tags')],[['relinks','-'],editor('relinks',routes)],
    ])assert.deepEqual(expect(args),engines.native(op));
    expect(['search'],2);
    expect(['search','word','--apply'],2);
    expect(['tags','--limit','1'],2);
    expect(['search','word','--limit','-1'],2);
    for(const [path,text] of Object.entries(files))assert.equal(readFileSync(join(root,path),'utf8'),text);
    assert(!readdirSync(root).some(x=>x.startsWith('.mdbase')));
  } finally {rmSync(root,{recursive:true,force:true})}
});
