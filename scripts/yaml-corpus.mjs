import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {nativeEngine,wasmEngine,stringify} from '../lib/node.mjs';

const dev = process.argv.includes('--dev');
const reference = nativeEngine('build/mdbase-oracle');
const blood = nativeEngine(dev?'build/dev':'build/mdbase');
const wasm = await wasmEngine(readFileSync(dev?'build/dev.wasm':'build/mdbase.wasm'));
const templates = new Map();
const add = (group,documents)=>{
  for (const s of documents) templates.set(s,group);
};
add('plain',[
  '', 'x:', 'x: ~','x: /', 'x: 💭 # 🏔','x: A #\t', 'x: "a b"', 'x: ["😀", "Hi"]', 'x: 2026-03-01 12:30:00+04:00',
  'x: :zone','x: ?answer','x: ? key','x: - task','x: #comment', 'x: #comment\n  "v" # literal',
  'x: a # comment\n  b', 'x: a\n  b\n  c', 'x: a\n\n  b\n  c','x: a\n  # inside\n  b',
  'x: http://example.com/a:b#fragment', 'x: "quoted" suffix','x: !!str', 'x: a: b', 'x: [Journal](note.md)',
  'x: [[Projects/Thing]]', 'x: ![[Image.png]]', 'x: "[[Page#Heading|Title]]"','x: &','x: *missing',
  'x: 😇😇\n  🖋️', 'x: title:','x: title: # comment','x: -','x: - # comment',
  'x: #foo\nz: #bar', 'x:\ttrue\t#comment','x: zero\u0000end','x: a\u0007b','x: a\rb','x: \u00a0\u2003.',
  'x:\n\t- tab','x:\n  \tno','x: 2020-01-01\n  continuation: false','x: @bad', 'x: \u0060bad',
  'x: yes\n---\ny: false','x: false\n...\n# end', 'x: null\n... # done','---\nx: yes\n...','%YAML 1.2\n---\nx: no',
  '# header\n  x: val\n  # middle\n  second: "Y"','x: [[a,b]] # alias','x: *a\nz: &a 1',
]);
add('keys',[
  'x: one\nx: two','x: A\n"x": B', 'null: ok', 'true: a\nfalse: b', '1: a\n01: b', 'null: a\n~: b', '? key\n: value',
  'x : ok # yes',"'x'   : true", '"x":hi','"x": hi', ' x:\n - a\n - b', ' x: 1\ny: 2',
  ': empty','"": value','x: {"": 1, a: 2}','#: ignored','-bad: work', '"💭": ok','a:b: x',
  'x: 2\n<<: hello','!!str x: y','&test x: y','[a,b]: c','- name: n\n  age: 2', 'x: "value"\n  extra',
  'foo\t: 9\nx: 3', ' x: \n  - value\n y: ok',
]);
add('quoted',[
  '"multi\n  line"', "'multi\n  line'",'"folded\n\n  line"', "'folded\n\n  line'", '"line\\\n  wrap"',
  '"abc\nline"', '"a   \n   b"',"'a\n  #hash\n  b'",'"a\\u0062\\U0001F995"', '"\\uD800"',
  '"\\uD83D\\uDE80"', '"\\x7f"', '"\\N\\L\\P"', '"\\e\\a\\v"', '"\\z"', '""#close',
  "'a''b'", "'unterminated", '"bad\tvalue"', '"\\0"', '"\\r\\n"', "'a\n  b' # extra"
].map(s=>'x: '+s));
add('flow',[
  '[a, b,]', '[a,,b]', '[a, , b]', '[,]', '[]','[a: b, c: d]','[{a: b}, {url: http://example.com}]',
  '{ok: true, x: 1}', '{a:1, b:2}', '{no colon}', '{x:,y:2}', '{"x":1,"y":2}', '{a: , b: c}', '{a,b,c}',
  '{"x": "a: b"}', '{a: yes, a: no}', '{"x":["中文", "👋"]}', '{a: 1, b: {c: []}}','{a: [one, two], b: 3,}',
  '[one,\n  two,\n  three]', '[one,\n  # skip\n  two,\n]', '[\n  a,\n  b\n]', '[a,\nb]', '[a, # inline\n  b]',
  '[\n  a, # first\n  b # last\n]', '[1, 2', '[a, b]]', '[1, {a: "x", b: 2}] # kept',
  '["hello\n  there", "second"]', '[a b, c d]', '["A":"B"]','[foo: bar,baz]', '{a: !!int "2", b: 3}',
  '[! "42", !!str 42]', '{? k: v}', '{[a,b]: 1}', '[http://foo.com:80/, {{name}}]', '[2026-01-01, 03:04]',
  '[a, &note value, *note]', '{a: &note [1, 2], b: *note}', '{x: y, z: true} # test', '[ [ [ yes ] ] ]'
].map(s=>'x: '+s));
add('flow',[
  '{true: 2, false: 3, 123: abc, yes: 1}', '{a: :x, b: :}', '[a: b: 1]', "['': v, : v]", '[a:b,c:d]',
  '[a: [a],b: {a: 2}]', '[a:,b]', '[?: 1]', '{! b: 1}', '{!str x: 2}', '[a,[b]]', '[a[b],c]',
  "{ quote: 'foo\n  bar'}", "['abc\n    # abc\n a']", '[one,\n#hi\n  two]', "{'': 2}",
  '[true: 1, 12: 2, null: 3]', '{ &n key: 1, *n: 2 }', '[\\text,no]', "[! 42, ! True, !!float '2']",
  '[!!str &n 2, *n]', '[!<tag:yaml.org,2002:str> 3]', '{a:b: c}', "['': v]", "['k' :42]", '{true, false, null}',
  '[{priority: 1, title: "Go: now"}]', '[a,\n  "b # kept", # comment\n  c, # stop\n]',
  '["hello",\n  [a, b, c],\n  {note: "Done"}\n] # trailing',
  '[!!str]', '[!!str , x]', '[!, x]', '[! ]', '[! x]', '[&a, *a]', '[&a , *a]',
  '{key: &a, other: *a}', '{key: !!str }', '[!!null]', '[!!str null, !!bool 0]', '[!<tag:yaml.org,2002:str>]',
  '[!bar 42]', '[!!int "true"]', '[!!float 1, 1., 3.14]', '[!!str, !]', '[&a 42, &a 7, *a]',
  '[{a: b, b: c}, {d: e}, [f: g]]', '[! "a", !!bool true, !!str null, !!seq [a, b]]',
  '["literal: text",one,two,2:45]', '[www.example.com:8888, http://localhost:7000/]',
  '[1, 2,\n 3,\n 4\n ]', '[\n  &a {x: 1},\n  *a,\n  *a,\n  *a\n]', '[foo: a: b]',
  '{a : c,b : d}', '{a: 1, a: 2, a: 3}', '[a, b} ', '{a: foo\n  # comment\n  , b: something}',
  '[a,\n  # comment\n  "abc # hi"]','[a,\n  # b,\n  c]', '[ -1, +2, 2e4 ]'
].map(s=>'x: '+s));
add('quoted',[
  "'x \n  y'", '"a\nb"', '"a\n  b" # end', '"a\\\n\n  b"', '"a   \\\n  b"', '"a\n  "',
  '"a\\\\\n  b"', '"a\n  # not a comment\n  b"', "'a\n  # not a comment\n  b'",
  "'a\n   b''s\n  c'", "'a \n\n\n b'", '"a\\n\n b"', '"folded\n  list"]'
].map(s=>'x: '+s));
add('tags',[
  '!!str 1', '!!str true', '!!bool "FALSE"', '!!null null','!!int 0x2A','!!float "2.5"',
  '!!float 8','!!float .inf','!!int 2.0','!!seq [1, true]','!!map {a: 2}', '!!timestamp 2000-04-12',
  '! 007', '!unknown something','!<tag:yaml.org,2002:str> 42', '!!str |\n  a\n  b', '!!str ""',
  '!!str &value 2\ny: *value','&n !!str false\ny: *n','!!str !!int 2', '!!seq\n  - a\n  - b'
].map(s=>'x: '+s));
add('anchors',[
  'x: &name hi\ny: *name', 'x: &list [one, two]\ny: *list','x: &a\n  title: Hi\ny: *a',
  'x: &a {foo: 1, tags: [a, b]}\ny:\n  <<: *a\n  foo: 2','x: &a {hello: 1}\ny: {<<: *a}',
  'x: &a 1\ny: &a 2\nz: *a', 'x: &x [*x]', 'x: &a *a', 'x: &copy >-\n  red\n  blue\ny: *copy',
  'x: &first 2\ny: &second *first\nz: *second', 'x: [ &q val, *q, *q ]','x: &a\n  - a\n  - b\ny: [*a, c]',
  'x: &foo 1\ny: [*foo, *foo]', 'x: &a\ny: *a','x: &a foo # name\ny: *a # alias',
]);
add('sequence',[
  'x:\n  - name: a\n    number: 1\n  - name: b\n    number: 2',
  'x:\n- key: value\n  list:\n    - one\n    - two\n- key: other',
  'x:\n- name: a\n  detail: |\n    one\n    two\n- name: b\nz: 2',
  'x:\n  - - first\n    - second\n  - - third\n    - fourth',
  'x:\n  - first\n    second\n  - third', 'x:\n- "a: b"\n- "c # d"\n- http://google.com',
  'x:\n  child:\n    list: []\n    more:\n    - one\n    - two',
  'x: \n- a\n# label\n- b\n# tail','x:\n - |\n   hello\n - >\n   there',
  'x:\n   - 1\n  - 2','x: [1, 2]\n- 3','x:\n  -\n  -\n  - two','x:\n    field: a\n    # end\nz: ok',
  'x: # note\n  - one\n  - two','x:\n  nested: 1\n  next: true\n# heading\n  final: yes',
]);
for (const kind of ['|','>']) for (const mode of ['','-','+','2','2-','+2','0','--']) {
  add('blocks',['','  hi','  hello\n  world','  a\n\n  b\n','    nested\n  line', '   \n  ab', '  abc\n    code\n  def',
    '\n   a\n  \n    b\n','  a\n  \n  b', '   \n\n', '  a\n\n\n','  #tag\n  ---\n  café', '  one\n   \n  two',
    '\tab', '   \tcode\n  tail'].map(x=>'x: '+kind+mode+' # text\n'+x));
}
add('numbers',[
  '0','-0','+0','+0003','0xA','0o77','0b11','1_000','1.0e+4','-0.0','-.25','.5','1.','1e02','1e-6','1e309',
  '9007199254740993','9223372036854775808','18446744073709551615','18446744073709551616','0xFFFFFFFFFFFFFFFF',
  '3.141592653589793','2.2250738585072014e-308','-9223372036854775809','inf','.nan','.Inf','Yes','No','Y','On',
  'false','NULL','2024-06-01','11:22:33','~','003','FALSE','True','nulL'
].map(s=>'x: '+s));

function* cases() {
  const settings = [
    ['note.md','\n','---\n','---\nBody\n', ''],
    ['note.md','\r\n','\ufeff---\r\n','---\r\n# A\r\n\r\n','','right: 2\n'],
    ['view.base','\n','','','', ''],
    ['note.md','\n','---\n','---','left: old\n','right: 2\n']
  ];
  for (const [yaml,group] of templates) {
    for (const [path,eol,before,after,first,last=''] of settings) {
      const source = before+(first+yaml+'\n'+last).replaceAll('\n',eol)+after;
      yield [group,yaml,{op:'parse',path,source}];
      yield [group,yaml,{op:'write',path,source,set:{added:'Updated 📖'}}];
      yield [group,yaml,{op:'write',path,source,set:{x:'new # title'}}];
      yield [group,yaml,{op:'write',path,source,remove:['x']}];
    }
  }
  for (const open of ['---\n','---\r\n','--- \n','---\r','-----\n','\n---\n','\ufeff---\n','\ufeff\ufeff---\n',''])
    for (const close of ['---','---\n','---\r\n','...','...\n','--- \n','----\n','\n---\n','']) {
      const source=open+'x: 1\n'+close;
      for (const body of [undefined,'','Text','---\nflag: yes\n---\n','\ufeffStart\n']) {
        const op=body===undefined?'parse':'write';
        yield ['framing',open+'|'+close,{op,path:'note.md',source,body}];
      }
    }
}
const rows = [...cases()];
const differences = [];
const counts = {};
for (let i=0;i<rows.length;i+=256) {
  const part = rows.slice(i,i+256);
  const input = part.map(row=>row[2]);
  const want = reference.batch(input);
  const got = blood.batch(input);
  assert.deepEqual(wasm.batch(input),got);
  for (let j=0;j<part.length;j++) {
    const [group,yaml,request]=part[j];
    const stat=counts[group]??={tested:0,parse:0,write:0};
    stat.tested++;
    if (!isDeepStrictEqual(want[j],got[j])) {
      stat[request.op]++;
      differences.push({group,yaml,request,want:want[j],got:got[j]});
    }
  }
}
console.log('YAML differential',rows.length,'cases,',differences.length,'differences');
for (const [key,value] of Object.entries(counts)) console.log(key,value);
if (differences.length) {
  writeFileSync('build/yaml-diffs.json',stringify(differences,2));
  process.exitCode=1;
}
