import {fail,issue} from './values.mjs';
import {digest} from './contracts.mjs';

function encodeDiagnostic(w,source){
  const {tier,location,type,...rest}=source;
  const item=w.issue.enc(issue(rest));
  if(typeof location==='string')item.set(4,location);
  if(typeof type==='string')item.set(5,type);
  item.set(6,tier);
  return item;
}

// A targeted request preserves order and repeats. Full validation advances
// by UUID in bounded pages. Never drop diagnostics to make a result fit.
export async function validate(snap,params){
  const {sdk}=snap,{wire:w}=sdk;
  const select=params.get(0),page=params.get(1);
  let paths;
  if(select!==undefined){
    if(!Array.isArray(select)||select.length>1000)fail('invalid_request','validation_bounds');
    paths=select.map(ref=>snap.path(w.target.dec(ref)));
  }else{
    const after=page?.has(0)?w.target.dec(page.get(0)):'';
    const ids=Object.values(snap.view.visible.ids).map(path=>snap.recordId(path)).filter(id=>id>after).sort();
    if(!page&&ids.length>1000)fail('too_large','validation_bounds');
    paths=ids.slice(0,1000).map(id=>snap.path(id));
  }
  if(!paths.length)return [];
  const {records}=await snap.read('many',{paths,include:{diagnostics:true,tiers:true}});
  const rows=[];
  let issues=0,bytes=8;
  for(const record of records){
    const encoded=new Map([[0,w.target.enc(snap.recordId(record.path))],
      [1,record.diagnostics.map(item=>encodeDiagnostic(w,item))],
      [2,record.path],[3,digest(record.revision)]]);
    issues+=record.diagnostics.length;
    bytes+=sdk.encode(encoded).length;
    if(issues>4096||bytes>1<<20){
      if(!page||!rows.length)fail('too_large','validation_budget_exceeded');
      break;
    }
    rows.push(encoded);
  }
  return rows;
}
