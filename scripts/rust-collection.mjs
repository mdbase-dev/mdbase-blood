import assert from 'node:assert/strict';
// The pinned official spec adapters capture 2026-01-01T00:00:00Z and the
// zero seed. The corresponding Blood inputs must set these explicitly.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parse, stringify } from '../lib/engine.mjs';

export const instant = '2026-01-01T00:00:00Z';
export const seed = '00'.repeat(32);
export function requestForRust(req) {
  const operations = req.operations.map(({clock, seed:entropy, ...row}) => {
    if (clock !== undefined && (clock.instant ?? clock) !== instant) throw Error('Clock differs from fixture clock');
    if (entropy !== undefined && entropy !== seed) throw Error('Seed differs from fixture seed');
    return row;
  });
  return stringify({...req, operations});
}

export function rustBytes(input, binary='build/mdbase-oracle') {
  const child = spawnSync(binary, ['--collection'], {input, maxBuffer:256*1024*1024});
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error('Rust exited with ' + (child.signal || child.status) + '\n' + child.stderr);
  return child.stdout;
}

export function rustBatch(requests) {
  const text = rustBytes(requests.map(requestForRust).join('\n')+'\n').toString('utf8');
  const results=text.trimEnd().split('\n').map(parse);
  if(process.env.MDBASE_PLAN_CAPTURE){
    let cases='';
    for(const [i,set] of requests.entries())for(const [j,request] of set.operations.entries()){
      if(request.op==='record_history')cases+=stringify({request,expected:results[i].results[j]})+'\n';
    }
    if(cases)appendFileSync(process.env.MDBASE_PLAN_CAPTURE,cases);
  }
  return results;
}

import {createHash} from 'node:crypto';
// These revisions are host metadata absent from Connect's fixture adapters.
// Recompute them for the oracle instead of dropping them from the comparison.
const revision = text => 'sha256:'+createHash('sha256').update(text).digest('hex');
export function withRevisions(row) {
  if (Object.hasOwn(row,'document') && typeof row.body==='string' && typeof row.document==='string')
    return {...row, revision:revision(row.document), body_revision:revision(row.body)};
  return row;
}

// Compare the adapter's actual data, ignoring human-readable diagnostic
// wording. Inspect operation-specific metadata added by the Blood host.
export function comparable(input, op) {
  const value = structuredClone(input);
  if (value.error) {
    delete value.error.message;
    if (value.error.details && Object.keys(value.error.details).length===0) delete value.error.details;
  }
  for (const key of ['diagnostics','issues']) {
    for (const issue of value[key]??[]) delete issue.message;
  }
  if (value.frontmatter_changed) {
    assert.ok(['update','create','rename'].includes(op));
    assert.ok(Array.isArray(value.frontmatter_changed));
    delete value.frontmatter_changed;
  }
  if (op==='delete' && value.deleted===true) { delete value.deleted; delete value.path; }

  return value;
}
