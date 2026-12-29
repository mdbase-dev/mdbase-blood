import { readFileSync } from 'node:fs';
import { instant } from './rust-collection.mjs';
const type = readFileSync('examples/tasks/_types/task.md','utf8');
export const path = i => 'Tasks/'+String(i).padStart(6,'0')+'.md';
export function snapshot(n, links) {
  const files = {'mdbase.yaml':'spec_version: "0.3.0"\nsettings: {timezone: UTC}\n','_types/task.md':type};
  for (let i = 0; i<n; i++) {
    const id = String(i).padStart(6,'0');
    const due = '2027-01-'+String(1+i%28).padStart(2,'0');
    files[path(i)] = [
      '---','type: task','title: Task '+id,'status: '+(i%4?'open':'done'),
      'priority: '+(1+i%5),'due: '+due,'tags: [task, area/'+i%11+']','---',
      'A short note for task '+id+'.',links?'See [['+path((i+1)%n).slice(0,-3)+']].':'',''
    ].join('\n');
  }
  return files;
}
const clock = instant;
export const query = {op:'query',types:['task'],where:'status == "open" && priority <= 3',select:['title','due'],
  order_by:[{field:'priority'},{field:'due'}],limit:25,clock};
