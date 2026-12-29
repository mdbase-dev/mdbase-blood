// Compare spellings, bounds, deduplication and budget failures with
// capture_source_tags in the pinned Connect Core.
import {readFileSync,writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {nativeEngine,wasmEngine} from '../lib/node.mjs';
import {rustBatch} from './rust-collection.mjs';
const bin=process.argv.includes('--dev')?'build/dev':'build/mdbase';
const native=nativeEngine(bin),wasm=await wasmEngine(readFileSync(bin+'.wasm'));
const sources=[];
for(const group of ['body','checkbox','common','nested-code','plain-fence']){
  const {cases}=JSON.parse(readFileSync('.reference/runtime/conformance/oracle/obsidian-1.12.7/'+group+'-tags.observed.json'));
  for(const c of cases)sources.push(c.source??'---\ntags: '+JSON.stringify(c.raw_tags)+'\n---\n'+c.body);
}
const words=['#a','#p/1#q_2','#9','#foo_','#v__w','#hi_!','#🧵','#漢字','#dépôt','#n/n1#N','#_','#€','#Ñ',
  '#x\u00a0#xx','#q\ufeff#z','#o\u0085#y','#é','abc','#alpha#2##b','#_0#q','#a-','123#no','é#word','«#mot»',
  '🌟#星','(##yes)','*#em*','~~#no~~','`','~','> ','<x>','<!--','-->','[[a#b]]','![[#head|#alias]]',
  '[[',']]','[a](#link "test")','\\#escaped','$$','</PRE>','\t','    ','\\'];
const prefixes=['',' ','    ','\t','    > ','- ','20) ','+ [x] ','> - ','> > ','>    ','+ [ ] ','### ','# ',
  ' \t','    - [ ] ', '    2. ',' - > ','==','>\t','  +   '];
const lines=['~~~','~~~abc','~~~  ','```','```ts','``','`','~~~ #lang','<div>','</div>','<script>','<details>',
  '<?','<!-- x','-->','> #foo','- [x] #bar','- #Foo','***','====','---','',' ','## heading','x','    #foo','-    ','>','$$','    - [X] #item'];
const tags=[[],['tag'],['tree/k','k','K','#A','a'],['a','a'],[null,false,17],['123'],['#tag words','x,y'],
  ['★','😄','fête','🟢'],['###abc', '#', '', '#real'],['a/b/c','_x','##','B-2'],'plain','two tags','foo,bar','',null,99,{},true];
let seed=0x91b45f;
const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/2**32*n);};
const pick=xs=>xs[random(xs.length)];
for(const prefix of prefixes)for(const word of words)for(const suffix of ['\n#done','\r\n\r\n #done', ' #more\n\n#end'])
  sources.push(prefix+word+suffix);
for(let trial=0;trial<6000;trial++){
  const eol=random(5)?'\n':'\r\n';
  const source=[];
  if(random(4))source.push('---',pick(['tags','tags','tags','Tags','TAGS'])+': '+JSON.stringify(pick(tags)),'---');
  for(let n=1+random(12);n>0;n--){
    let group=random(3)?pick(prefixes):'';
    if(random(2))group+=pick(lines);
    else for(let k=1+random(7);k>0;k--)group+=pick(words)+pick([' ',' ','','',',','\t']);
    source.push(group);
  }
  sources.push(source.join(eol));
}
for(const n of [4095,4096,4097]){
  sources.push('#'+'a'.repeat(n),'#x '.repeat(n),'---\ntags: '+JSON.stringify(Array(n).fill('a'))+'\n---\n',
    '---\ntags: [a]\n---\n'+'#x '.repeat(n));
}
sources.push('---\ntags: [invalid\n---\n#ok','---\ntags:\na: }\n---\n','---\n---\n','');
for(const n of [300_000,700_000,999_997,1_000_001,1_048_576]){
  sources.push('a'.repeat(n),'    '+'a'.repeat(n),'~~~\n'+'a'.repeat(n)+'\n~~~','`'+'a'.repeat(n)+'`','#x '+'a'.repeat(n));
}
const stats={cases:0,exact:0,bounded:0,refusals:0,differences:0};
const failures=[];
for(let first=0;first<sources.length;){
  const operations=[];
  let bytes=0;
  while(operations.length<256&&bytes<1500000&&first<sources.length){
    const source=sources[first++];
    operations.push({op:'bases_source_tags',source});
    bytes+=Buffer.byteLength(source);
  }
  const [{results:expected}]=rustBatch([{files:{},operations}]);
  const actual=native.batch(operations);
  assert.deepEqual(wasm.batch(operations),actual);
  assert.equal(actual.length,expected.length);
  for(const [i,observed] of actual.entries()){
    const want=expected[i];
    stats.cases++;
    if(want.refusal)stats.refusals++;
    else if(want.exact)stats.exact++;
    else stats.bounded++;
    if(!isDeepStrictEqual(want,observed)){
      stats.differences++;
      if(failures.length<1000)failures.push({case:stats.cases,bytes:Buffer.byteLength(operations[i].source),
        source:operations[i].source.slice(0,1200),want,observed});
    }
  }
}
console.log('Source tags',stats);
if(failures.length){
  writeFileSync('build/tag-differences.json',JSON.stringify(failures,null,2));
  for(const entry of failures.slice(0,4))console.error(JSON.stringify(entry).slice(0,480));
  process.exitCode=1;
}
