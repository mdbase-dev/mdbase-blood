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
