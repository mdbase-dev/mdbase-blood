// Exercise both the production TypeScript client and its own package tests.
// Require positive dispatch evidence separately from each child process.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const dir=mkdtempSync(resolve(process.env.MDBASE_TEST_DIR??'build','hybrid-parity-'));
try{
  for(const args of [
    ['--compare','--backend','hybrid-control','--filter','^(basics|temporal|guarded)$'],
    ['--compare','--backend','hybrid','--steps','1536',...process.argv.slice(2)],
    ['--hybrid'],
  ]){
    const log=resolve(dir,'calls.tsv');
    writeFileSync(log,'');
    const child=spawnSync('scripts/package-tests',args,{
      stdio:'inherit',env:{...process.env,MDBASE_PLANNER_LOG:log,MDBASE_PLANNER_TARGET:'embedded'},
    });
    if(child.error)throw child.error;
    assert.equal(child.status,0,child.signal??args[0]);
    const totals=Array(15).fill(0);
    for(const line of readFileSync(log,'utf8').trimEnd().split('\n')){
      const columns=line.split('\t').slice(1).map(Number);
      assert.equal(columns.length,totals.length,'rebuild with make node-hybrid');
      columns.forEach((n,i)=>{
        assert.ok(Number.isSafeInteger(n)&&n>=0);
        totals[i]+=n;
      });
    }
    const [submit,head,recovery,submitNs,headNs]=totals;
    assert.ok(submit>0 && head>0,'no planner evidence');
    const control=args.includes('hybrid-control');
    if(control)assert.equal(submitNs+headNs,0,'control dispatched to Blood');
    else assert.ok(submitNs>0 && headNs>0,'no embedded planner evidence');
    const [updateBytes,catalogRefs,catalogMisses]=totals.slice(-3);
    assert.equal(catalogMisses,0,'unexpected loss of resident catalog');
    console.log(control?'Rust control calls':'Blood calls',args[0],{submit,head,recovery,updateBytes,catalogRefs,catalogMisses});
  }
}finally{
  rmSync(dir,{recursive:true,force:true});
}
