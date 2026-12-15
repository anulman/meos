// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCalendarMirror} from '../backend/calendar-mirror.mjs';

function fixture(){
 let sequence=0,reads=0,time=1,nextSyncAt=null,fail=false,title='Original';
 const calls=[],store={transaction:fn=>fn({get:()=>sequence,set:(_,value)=>{sequence=value}})};
 const planner={status:()=>({nextSyncAt}),async invoke(name,input){
  calls.push({name,input});
  if(fail)throw Error('projection_unavailable');
  return {sequence:input.sequence,committed:true};
 }};
 const mirror=createCalendarMirror({store,planner,now:()=>time,connection:()=>({generation:'g1'}),snapshot(){
  reads++;
  return {items:[{id:'event',summary:title}],drafts:[],conflicts:[],metadata:{}};
 }});
 return {mirror,calls,reads:()=>reads,fail:value=>{fail=value},rename:value=>{title=value},defer:until=>{nextSyncAt=until},setTime:value=>{time=value}};
}

test('idle ticks backfill once and skip rebuilding a published projection',async()=>{
 const f=fixture();
 await f.mirror.publish({changed:false});
 for(let i=0;i<10;i++)await f.mirror.publish({changed:false});
 assert.equal(f.reads(),1);
 assert.equal(f.calls.length,1);
 f.rename('Changed on Google');
 await f.mirror.publish();
 await f.mirror.publish({changed:false});
 assert.equal(f.reads(),2);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[1].input.items[0].summary,'Changed on Google');
});

test('idle ticks retain projection work across auth backoff and failed attempts',async()=>{
 const f=fixture();
 await f.mirror.publish();
 f.rename('Changed while deferred');
 f.defer(10);
 await f.mirror.publish();
 await f.mirror.publish({changed:false});
 assert.equal(f.reads(),1);
 f.setTime(10);
 f.fail(true);
 await assert.rejects(f.mirror.publish({changed:false}),/projection_unavailable/);
 f.fail(false);
 await f.mirror.publish({changed:false});
 await f.mirror.publish({changed:false});
 assert.equal(f.reads(),3);
 assert.equal(f.calls.length,3);
 assert.equal(f.calls[2].input.items[0].summary,'Changed while deferred');
});
