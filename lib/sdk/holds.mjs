import {fail} from './values.mjs';

// Only folder peers persist decisions. This capability keeps the SDK wire
// token separate from public mutation IDs and from the checkout choices.
export const reviewedChoice=Symbol('reviewed SDK hold');
async function fingerprint(sdk,target,how,text){
  const bytes=sdk.encode([target,how,text??null]);
  const sum=new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes));
  return Array.from(sum,b=>b.toString(16).padStart(2,'0')).join('');
}

// A choice frame covers one exact SDK Hold. A checkout may need decisions
// for more than one file. Never infer the rest from this one response.
export async function choose(peer,snap,m) {
  if(typeof peer.resolveHolds!=='function')fail('upgrade_required','unsupported_method');
  const {sdk}=snap,{wire:w}=sdk;
  const target=m.get(0);
  let uuid=target,expected;
  if(Array.isArray(target)){
    if(target.length!==3 || target[0]!==1 || !(target[2] instanceof Uint8Array) || target[2].length!==32)
      fail('invalid_request','invalid_hold_target');
    [,uuid,expected]=target;
  }
  if(!(uuid instanceof Uint8Array) || uuid.length!==16 || [...m.keys()].some(k=>![0,1,2].includes(k)))
    fail('invalid_request','invalid_hold_target');
  const id=w.target.dec(uuid);
  const how=w.holdResolution.dec(m.get(1));
  if(how==='use'?typeof m.get(2)!=='string':m.has(2))fail('invalid_request','invalid_choice_text');
  const token=expected&&peer[reviewedChoice]?await fingerprint(sdk,target,how,m.get(2)):undefined;
  if(token){
    const previous=await peer[reviewedChoice](token);
    if(previous)return {id,submitted:previous.receipt};
  }
  const index=snap.holds.findIndex(h=>h.id===id);
  if(index<0)fail('not_found','hold_not_found');
  if(expected){
    const bytes=sdk.encode(w.hold.enc(snap.holds[index]));
    const hash=new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes));
    if(hash.some((b,i)=>b!==expected[i]))fail('conflict','hold_changed','Review the current versions before choosing.');
  }
  const row=snap.view.record_holds[index];
  if(!snap.view.reviewable || snap.holds.length!==1 || row.removed || row.theirs_path)
    fail('conflict','incomplete_review','Review the full set of edits in the checkout.');
  try{
    const decision={id:row.id,revision:row.revision,how,...how==='use'&&{text:m.get(2)}};
    const key=sdk.uuidv7();
    const result=token?await peer[reviewedChoice](token,key,[decision]):await peer.resolveHolds(key,[decision]);
    return {id,submitted:result.receipt};
  }catch(error){
    if(['hold_changed','dirty_checkout'].includes(error.code))
      fail('conflict','hold_changed','Review the current versions before choosing.');
    if(['incomplete_review','checkout_held'].includes(error.code))
      fail('conflict','incomplete_review','Review the full set of edits in the checkout.');
    if(error.code==='capture_rejected')fail('conflict','resolution_rejected','This edit cannot be applied. The drafts are still held.');
    throw error;
  }
}
