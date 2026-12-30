import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const home=mkdtempSync(join(process.env.MDBASE_TEST_DIR||'build','fieldnotes-'));
const root=join(home,'site');
function run(args,expected=0) {
  const child=spawnSync('build/library/example',[root,...args],{encoding:'utf8',timeout:30000});
  if (child.error) throw child.error;
  assert.equal(child.status,expected,child.stderr);
  assert.equal(existsSync(join(root,'.mdbase','host.json')),false);
  return expected===0?JSON.parse(child.stdout):child.stderr;
}
try {
  const receipt=run(['--demo']);
  assert.match(receipt.id,/^[0-9a-f-]{36}$/);
  assert.equal(receipt.refused,'conflict');
  assert.deepEqual(receipt.changes.map(c=>c.path).sort(),['Plan.md','Ridge.md']);
  assert.equal(receipt.link,'Meet at [[Ridge]].\n');
  assert.equal(receipt.backlinks.length,1);
  assert.equal(readFileSync(join(root,'Plan.md'),'utf8'),receipt.link);
  for(const name of ['Camp.md','Wrong.md','.mdbase-blood-txn'])assert.equal(existsSync(join(root,name)),false);
  assert.match(run(['--demo'],1),/new directory/);
  const read=run([]);
  for(const result of [receipt,read]) {
    assert.equal(result.byOldName.id,receipt.id);
    assert.equal(result.byOldName.path,'Ridge.md');
    assert.deepEqual(result.view.records.map(r=>r.id),[receipt.id]);
    assert.equal(result.view.records[0].frontmatter.n,2);
    assert.deepEqual(result.problems,[]);
  }
  console.log('Blood library client verified create, batch, filter, old name and ID, stale guard, change feed, rename and backlink after restart.');
} finally { rmSync(home,{recursive:true,force:true}); }
