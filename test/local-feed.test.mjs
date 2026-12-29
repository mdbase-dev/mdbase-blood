import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ChangeFeed} from '../lib/local-feed.mjs';

function item(i) {
  const id=String(i).padStart(8,'0');
  return {id,path:'Items/'+id+'.md',revision:'version 1'};
}
function rows(start,n) { return Array.from({length:n},(_,index)=>item(start+index)); }
const emit=(feed,put)=>feed.append(new Map(),{remove:[],put});

test('one change page can end inside a transaction with the same version',()=>{
  const feed=new ChangeFeed();
  const start=feed.since().cursor;
  emit(feed,rows(0,3));
  emit(feed,rows(3,1000).reverse());
  const one=feed.since(start);
  assert.equal(one.changes.length,1000);
  assert.equal(one.reset,false);
  assert.match(one.cursor,/:3:996$/);
  assert.deepEqual(one.changes.map(c=>c.id),rows(0,1000).map(c=>c.id));
  const two=feed.since(one.cursor);
  assert.deepEqual(two.changes.map(c=>c.id),rows(1000,3).map(c=>c.id));
  assert.equal(two.reset,false);
  assert.deepEqual(feed.since(two.cursor),{cursor:two.cursor,reset:false,changes:[]});
  assert.deepEqual(feed.since(one.cursor),two);
  const clean=new ChangeFeed();
  assert.equal(clean.since(one.cursor).reset,true);
});

test('the feed floor excludes partially retained versions and rejects invalid cursors',()=>{
  const feed=new ChangeFeed();
  const start=feed.since().cursor,key=start.split(':')[0];
  emit(feed,rows(0,1000));
  const checkpoint=feed.since().cursor;
  for(let n=1;n<=9;n++)emit(feed,rows(1000*n,1000));
  assert.equal(feed.since(start).reset,false);
  emit(feed,[item(10000)]);
  for(const cursor of [start,key+':1:999','',':',key+'::2',key+':0:3',key+':-1',key+':1:2:3',
    key+':+999999',key+':4:3.14',key+':4:18446744073709551616']) {
    assert.deepEqual(feed.since(cursor),{...feed.since(),reset:true},cursor);
  }
  const rest=[];
  let page=feed.since(checkpoint);
  for(let i=0;i<11;i++){
    assert.equal(page.reset,false);
    rest.push(...page.changes);
    if(!page.changes.length)break;
    page=feed.since(page.cursor);
  }
  assert.equal(rest.length,9001);
  assert.equal(new Set(rest.map(c=>c.id)).size,9001);
});

test('first observed write emits, exact echoes are suppressed and changing back is visible',()=>{
  const feed=new ChangeFeed(),a=item(7),b={...a,path:'renamed.md'};
  const before=new Map([[a.id,a]]),start=feed.since().cursor;
  feed.append(before,{remove:[],put:[]},[a]);
  emit(feed,[a]);
  emit(feed,[b]);
  emit(feed,[a]);
  feed.append(before,{remove:[a.id],put:[]});
  assert.deepEqual(feed.since(start).changes.map(c=>[c.path,c.kind]),[
    [a.path,'put'],[b.path,'put'],[a.path,'put'],[a.path,'remove']
  ]);
});
