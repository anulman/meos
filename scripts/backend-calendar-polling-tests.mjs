// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';import assert from 'node:assert/strict';
import {createCalendarPolling} from '../backend/calendar-polling.mjs';
function fixture(){let time=1000000;const values=new Map([['connection',{generation:'g1',credentials:{}}]]);const store={get:k=>structuredClone(values.get(k)),transaction:fn=>{const copy=new Map(values);const tx={get:k=>structuredClone(copy.get(k)),set:(k,v)=>copy.set(k,structuredClone(v))};const result=fn(tx);values.clear();for(const [k,v]of copy)values.set(k,v);return result}};const broker={listEvents:async()=>({items:[],nextSyncToken:'next'})};const args={store,broker,connection:()=>store.get('connection'),connectionKey:'connection',accessToken:async()=> 'synthetic',initialize:async()=> 'managed',now:()=>time,random:()=>.5};return {store,broker,core:createCalendarPolling(args),args,setTime:v=>time=v}}
const event=(id,status='confirmed')=>({id,status,summary:id});
test('pages and token are atomic; partial failure preserves last snapshot',async()=>{const f=fixture();await f.core.poll();const before=f.store.get('snapshot:primary');f.setTime(1060000);f.broker.listEvents=async i=>{if(i.pageToken)throw Error('offline');return {items:[event('new')],nextPageToken:'page2'}};await assert.rejects(f.core.poll());assert.deepEqual(f.store.get('snapshot:primary'),before);assert.equal(f.core.status().syncActive,false);assert.equal((await f.core.poll()).skipped,true)});
test('incremental requests preserve tombstones, follow pages, and carry initial token throughout',async()=>{const f=fixture();await f.core.poll();f.setTime(1060000);const calls=[];f.broker.listEvents=async i=>{calls.push(i);return i.pageToken?{items:[event('b','cancelled')],nextSyncToken:'final'}:{items:[event('a')],nextPageToken:'p2'}};await f.core.poll();assert.deepEqual(Object.keys(f.store.get('snapshot:primary').events),['a','b']);assert.equal(f.store.get('snapshot:primary').events.b.status,'cancelled');assert.equal(f.store.get('snapshot:primary').syncToken,'final');assert(calls.every(c=>c.syncToken==='next'));assert.equal(f.core.status().lastSyncAt,1060000)});
test('410 resets only after complete fresh snapshot; absent old events disappear',async()=>{const f=fixture();f.broker.listEvents=async()=>({items:[event('old')],nextSyncToken:'old-token'});await f.core.poll();f.setTime(1060000);f.broker.listEvents=async i=>{if(i.syncToken)throw Object.assign(Error('expired'),{status:410});return {items:[event('new')],nextSyncToken:'fresh'}};await f.core.poll();assert.deepEqual(Object.keys(f.store.get('snapshot:primary').events),['new'])});
test('durable lease prevents concurrent instances and stale results after disconnect',async()=>{const f=fixture();let release,entered;const ready=new Promise(r=>entered=r);f.broker.listEvents=async()=>{entered();return new Promise(r=>release=r)};const pending=f.core.poll();await ready;assert.equal((await createCalendarPolling(f.args).poll()).skipped,true);f.store.transaction(tx=>tx.set('connection',{generation:'g2'}));release({items:[event('stale')],nextSyncToken:'bad'});await assert.rejects(pending);assert.equal(f.store.get('snapshot:primary'),undefined)});
test('repeated pagination and missing final token fail closed',async()=>{for(const page of [{items:[]},{items:[],nextPageToken:'loop'}]){const f=fixture();f.broker.listEvents=async()=>page;await assert.rejects(f.core.poll());assert.equal(f.store.get('snapshot:primary'),undefined)}});
test('restart preserves cadence and snapshots; reconnect discards old tokens',async()=>{const f=fixture();await f.core.poll();const restarted=createCalendarPolling(f.args);assert.equal((await restarted.poll()).skipped,true);f.store.transaction(tx=>tx.set('connection',{generation:'g2',credentials:{}}));f.broker.listEvents=async i=>{assert.equal(i.syncToken,undefined);return {items:[],nextSyncToken:'fresh'}};await restarted.poll();assert.equal(f.store.get('snapshot:primary').generation,'g2')});
test('pre-attendance snapshots refresh once; failed refresh retains old token and successful refresh preserves RSVP',async()=>{
 const f=fixture(),old={generation:'g1',syncToken:'legacy-token',events:{invitation:event('invitation')},revision:4};
 f.store.transaction(tx=>{tx.set('snapshot:primary',old);tx.set('snapshot:managed',old)});
 f.broker.listEvents=async i=>{assert.equal(i.syncToken,undefined);throw Error('offline')};
 await assert.rejects(f.core.poll());assert.deepEqual(f.store.get('snapshot:primary'),old);
 f.setTime(2000000);f.broker.listEvents=async i=>{assert.equal(i.syncToken,undefined);return {items:[{...event('invitation'),attendees:[{self:true,responseStatus:'declined'}]}],nextSyncToken:'attendance-token'}};
 await f.core.poll();const fresh=f.store.get('snapshot:primary');assert.equal(fresh.attendanceVersion,1);assert.equal(fresh.events.invitation.attendees[0].responseStatus,'declined');
 f.setTime(2060000);f.broker.listEvents=async i=>{assert.equal(i.syncToken,'attendance-token');return {items:[],nextSyncToken:'next'}};
 await createCalendarPolling(f.args).poll();assert.equal(f.store.get('snapshot:primary').events.invitation.attendees[0].responseStatus,'declined');
});
test('failed managed readback does not checkpoint partial pages or extend freshness',async()=>{
 const f=fixture();await f.core.poll();f.setTime(1060000);
 const calls=[];let exporting=false,writes=0;
 f.args.flush=async ({write})=>{await write({id:'exported',kind:'create'},async()=>{exporting=true;writes++})};
 f.broker.listEvents=async input=>{
  calls.push(input);
  if(!exporting)return {items:[],nextSyncToken:'pre-write'};
  assert.equal(input.calendarId,'managed');assert.equal(input.syncToken,'pre-write');
  return input.pageToken?{items:[]}:{items:[event('exported')],nextPageToken:'more'};
 };
 await assert.rejects(createCalendarPolling(f.args).poll(),/missing_sync_token/);
 assert.equal(f.store.get('snapshot:managed').syncToken,'pre-write');
 assert.deepEqual(f.store.get('snapshot:managed').events,{});
 assert.equal(f.core.status().lastSyncAt,1000000);
 assert.equal(f.core.status().syncActive,false);
 assert.equal(calls.length,4);assert.equal(writes,1);
});
test('managed readback is fenced and bounded without publishing late results',async()=>{
 for(const reason of ['readback_deadline','poll_fenced']){
  const f=fixture();let reading=false;
  f.args.flush=async ({write})=>{await write({id:'exported',kind:'create'},async()=>{reading=true})};
  f.broker.listEvents=async ()=>{
   if(!reading)return {items:[],nextSyncToken:'pre-write'};
   if(reason==='readback_deadline')f.setTime(1060000);
   else f.store.transaction(tx=>tx.set('connection',{generation:'g2'}));
   return {items:[event('too-late')],nextSyncToken:'late'};
  };
  await assert.rejects(createCalendarPolling(f.args).poll(),new RegExp(reason));
  assert.equal(f.store.get('snapshot:managed').syncToken,'pre-write');
  assert.deepEqual(f.store.get('snapshot:managed').events,{});
  assert.equal(f.core.status().lastSyncAt,null);
 }
});

for(const multipage of [false,true])test('readback times out and aborts a stalled '+(multipage?'next page':'request'),async()=>{
 const f=fixture();let exporting=false,stalled;
 f.args.readbackMs=40;
 f.args.flush=async ({write})=>write({id:'created',kind:'create'},async()=>{exporting=true;return {...event('created'),etag:'ack'}});
 f.broker.listEvents=async ({signal,pageToken})=>{
  if(!exporting)return {items:[],nextSyncToken:'before'};
  if(multipage&&!pageToken)return {items:[event('created')],nextPageToken:'next'};
  stalled=signal;return new Promise(()=>{});
 };
 await assert.rejects(createCalendarPolling(f.args).poll(),/readback_deadline/);
 assert.equal(stalled.aborted,true);
 assert.equal(f.store.get('snapshot:managed').syncToken,'before');
 assert.ok(f.store.get('poll-state').verification.created.confirmed);
 assert.equal(f.core.status().syncActive,false);
});

test('reconnect neither carries the old generation verification nor uses its feed token',async()=>{
 const f=fixture();
 f.store.transaction(tx=>tx.set('poll-state',{generation:'g1',nextAt:2000000,verification:{old:{confirmed:true}}}));
 f.store.transaction(tx=>tx.set('connection',{generation:'g2',credentials:{}}));
 f.broker.listEvents=async ({syncToken})=>{assert.equal(syncToken,undefined);return {items:[],nextSyncToken:'new'}};
 await f.core.poll();
 assert.equal(f.core.status().syncActive,true);
 assert.equal(f.store.get('poll-state').verification,undefined);
});
