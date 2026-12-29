import { request, compare } from './helper-compare.mjs';
import { requests } from './schema-cases.mjs';

const cases = [request('info')];
for (const {op,...input} of requests) {
  // The package's public JSON.stringify transport rejects JS bigint.
  try { JSON.stringify(input); } catch { continue; }
  cases.push(request('validate_schema',input));
}
for (const input of [{}, {schema:{}}, {schema:{required:Array.from({length:256},(_,i)=>'x'+i)},instance:{}}]) {
  cases.push(request('validate_schema',input));
}
await compare('schema',cases);
