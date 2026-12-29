import { compare } from './compare.mjs';

// Only generate inputs here. Expected answers come from the pinned Rust core.
let seed = 0x9af5d3;
function random(n) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed * n / 2**32);
}
const pick = values => values[random(values.length)];
const array = (n, fn) => Array.from({ length: n }, (_,i) => fn(i));
function check(name, rows) {
  for (let i = 0; i < rows.length; i += 512)
    compare(name + ' ' + i, rows.slice(i, i+512).map(x => JSON.stringify(x)).join('\n') + '\n');
}

const corpus = ['a','X','é','ß','C','가','한','각','İ','Σ','ﬂ','\u0302','\u0301','\u0315','\u0323','\u00ad','\u200b','😀','.','a.md','b.md','/','~'];
const path = () => array(1+random(12), () => pick(corpus)).join('');
check('paths', [
  ...array(384, () => ({op:'path_key',path:path()})),
  ...array(512, () => ({op:'check_path',path:path()})),
  ...array(64, () => ({op:'equivalence_groups',paths:array(32,path)})),
  ...array(64, () => { const p=path(); return {op:'allocate_path', requested:p, existing:[p,...array(8,path)]}; }),
]);
const line = () => pick(['A','A','B','a','é','🕊','x','']) + pick(['\n','\r\n','\n']);
const body = () => array(random(18),line).join('') + pick(['','x','😀','']);
function change(s) {
  const lines = s.split('\n');
  lines.splice(random(lines.length), random(4), ...array(random(5), () => line().slice(0,-1)));
  return lines.join('\n');
}
check('diff3', array(2048, i => {
  const base = body();
  const edit = () => i%5 === 0 ? body() : i%5 === 1 ? base + body() : change(base);
  return { op:'merge_body', base, first:edit(), second:edit() };
}));
check('edits', array(512, i => {
  const base = body();
  const p = random([...base].length+1);
  const edits = [[p,p+random(4),line()]];
  if (i%4===0) edits.push([p,p,line()]);
  return {op:'body_edits', base, current: i%3===0 ? base : change(base), edits};
}));

const atoms = [null, true, false, 0, -2, 1.2, 42, 1e-7, 1e21, '123', 'yes', 'NO', 'null', 'true',
  '😀', 'one two', 'x: y', 'x,y', 'a\nb', 'a\nb\n\n', 'a\n b\n', ' pad ', '', '\n', 'foo#bar',
  '2026-10-29', "'a'", 'ñ', '[[Task]]', '"New"', 'open', 'task.md', '[x]', '<<', 'a\tb', 'hey #2', '\r', '\t'];
const value = n => {
  const v = () => value(n-1);
  switch (n && random(6)) {
    case 1: return array(random(4),v);
    case 2: return {name:v(), 'a:b':v(), nested:v()};
    default: return pick(atoms);
  }
};
const fm = () => pick(['', 'x: true\n', 'x:  1   # comment\ny: null\n', "x: 'd'\ny: foo\n",
  '# header\nx: "test" # note\ny: 3\n# end\n', 'x: [a, b]\n', 'x:\n- a\n- b\nz: other\n', 'x: {a: 1}\n',
  'x:\n    name: old\n    ok: true\n', 'x: &a [1]\ny: *a\n', "x: >-\n  Hi\n  there\n", 'x: | # text\n  one\n  two\n',
  'x: [1\n', 'x: 1\nx: 2\n', 'x: y\n  # note\n\n# ok\n', '# preface\n', 'x:\ny: 0\n', 'x:  \n  - y\n  - z\n',
  '{x: ok, y: 1}\n','- foo\n- bar\n', 'x: '+JSON.stringify(value(2))+'\n']);
const source = (path, yaml, text) =>
  (random(5) ? '' : '\ufeff') + (path.endsWith('.base') ? yaml : random(6) ? '---\n'+yaml+'---\n'+text : text)
    .replace(/\n/g, random(3) ? '\n' : '\r\n');
check('document',array(1536, i => {
  const path = pick(['n.md','t.md','v.base']);
  const s = source(path, fm(), pick(['body\n', 'body', '', '\n# test\n', '---\n']));
  return i%4 === 0 ? {op:'parse',path,source:s} : {op:'write',path,source:s,
    set: {x:value(3),new:value(2)},remove:pick([[],['x'],['y'],[]]),
    body: random(5) ? undefined : pick(['', 'new\n','\ufeffhi','---\nx: true\n---\n'])};
}));

check('moves',array(256, i => {
  const contents = array(6,body);
  const side = () => array(random(8), () => ({
    path: pick(['a','b','c','d']) + '/' + pick(['note.md','task.md','other.md']),
    content: (random(2) ? '---\nid: '+pick(['a','b','c'])+'\n---\n' : '') + pick(contents),
    file_id: pick(['a','b','c',undefined]),
  }));
  return {op:'detect_moves',id_field:i%2 ? 'id' : undefined, disappeared:side(), appeared:side()};
}));

const task = ['---','kind: mdbase.type','name: task','match:', '  path_glob: "tasks/**/*.md"',
  'schema:', '  dialect: json-schema-2020-12', '  value:',
  '    type: object','    properties:', '      flags: {type: array, uniqueItems: true}',
  'collection:', '  merge:', '    a: max', '    b: min',
  'lifecycle:', '  on_update:', '    set:', '      when: {now: true}', '---',''].join('\n');
const timestamp = () => pick(['2025-05-11T01:00:00Z','2025-05-11T01:30:00+10:00',
  '2025-05-10T17:30:00.005-01:30','2025-05-10T19:00:00Z','2025-05-15']);
const mergeFields = () => ({
  a:pick([1,2,1.1,5,null,undefined]), b:pick([12,3,9,'x',undefined]), when:timestamp(),
  flags: pick([[1,2],[1],[2,3],[4],undefined]),
  tags:pick([['a'],['b','a'],['c'], 'x', ['a','c','a'],undefined,null]),
  text:pick(['one','two','three',undefined]),
});
const blockMap = data => Object.entries(data).filter(([,v])=>v!==undefined)
  .map(([k,v])=>k+': '+ JSON.stringify(v)+(random(4) ? '' : '  # '+pick(['new','old']))+'\n').join('');
check('merge',array(1024,i=>{
  const path = pick(['tasks/a.md','tasks/d/a.md','a.md','view.base']);
  const variant = () => source(path,i%4 ? blockMap(mergeFields()) : fm(),pick(['x\n','y\n','a\nb\n','a\nc\n','']));
  const base=variant();
  const nextPath = () => pick([path,path,'n.md','m.md']);
  return {op:'merge',path,paths:{first:nextPath(),second:nextPath()},types:[task],base,first:variant(),second:variant()};
}));

const escapes = ['\\p{L}','\\pN','(a)\\1','a(?=b)','a(?!b)','(?<=a)b','(?<n>a)','\\b{start}','(?U)a+',
  '(?R)a','\\u0041','\\a','\\e','\\Z','[a[bc]]','[a&&b]','[a--b]','a{1001}','(a','a)','[a','*a','\\x{110000}',
  '\\x{D800}','\\xZZ','a{','[[:alpah:]]','a{}','(a{500}){500}','(?P<x>a)(?P<x>b)','[\\w-z]','[z-a]'];
const regexAlphabet = ['a','xy','ab','9','😀','café','A','_','ß','ç','\n','\r','1','!','\u000b',' '];
const word = () => array(random(12),()=>pick(regexAlphabet)).join('');
const atom = () => pick(['a','b','é','[a-z]','[[:word:]]','[[:^space:]]','[0-3x_]', '[^abc]','[à-ÿ]',
  '\\d','\\w','\\W','\\s','\\S','\\D','\\x61','\\x{1F600}', '.', '(?:a|b)', '(a|.b)', '(?i:A)','(\\w+|\\d*)']);
check('regex',[
  ...escapes.map(pattern=>({op:'regex_match',pattern,text:'a'})),
  ...array(2048-escapes.length,()=>({op:'regex_match', pattern:pick(['','(?i)','(?m)','(?s)','(?x)'])+
    pick(['','^','\\A','\\b','\\B'])+array(random(4),()=>atom()+pick(['','*','?','+','{1,4}','{2,}','??','*?'])).join('')+
    pick(['','$','\\b','\\z','|foo']),text:word()})),
]);
