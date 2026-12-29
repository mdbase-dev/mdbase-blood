export const target = 'Tasks/Book a car.md';
export const referer = 'Tasks/Check permits.md';
export const oldPath = 'Tasks/Print maps.md';
export const newPath = 'Z/Survey.md';
export const edit = [
  {op:'update',path:target,patch:{priority:1}},
  {op:'update',path:referer,patch:{priority:5}},
  {op:'rename',from:oldPath,to:newPath,update_refs:true},
];
export const options = {now:()=> '2026-12-01T00:00:00.000Z', seed:()=> 'aa'.repeat(32)};
