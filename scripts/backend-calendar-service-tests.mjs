// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {createCalendarService} from '../backend/calendar-service.mjs';
import {openCalendarDurableStore} from '../backend/calendar-durable-store.mjs';
import {calendarScopes} from '../backend/calendar-oauth.mjs';
function fixture(t,planner){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'calendar-service-'));let store=openCalendarDurableStore({directory});t.after(()=>{store.close();fs.rmSync(directory,{recursive:true})});let time=1000000,refresh=async()=>{throw Error('uncertain')};const broker={tokenExchange:async()=>({access_token:'synthetic-access',refresh_token:'synthetic-refresh',token_type:'Bearer',expires_in:3600,scope:calendarScopes.join(' '),id_token:'synthetic-id'}),refreshExchange:input=>refresh(input),verifyIdentity:async()=>({email:'owner@example.invalid',emailVerified:true}),createCalendar:async()=>({id:'managed-synthetic'}),listEvents:async()=>({items:[],nextSyncToken:'synthetic-token'})};const config={ownerId:'synthetic-owner',clientId:'synthetic.apps.googleusercontent.com',ownerEmail:'owner@example.invalid',origin:'https://meos.example.invalid',redirectUri:'https://meos.example.invalid/api/calendar/google/callback'};const create=()=>createCalendarService({config,store,broker,planner,now:()=>time});let service=create();const ctx={ownerId:config.ownerId,session:'synthetic-session'};const connect=async()=>{const r=await service.connect(ctx);return new URL(r.authorizationUrl).searchParams.get('state')};const callback=state=>service.callback({...ctx,state,code:'synthetic-code'});const key='connection:'+createHash('sha256').update(config.ownerId).digest('hex');return {directory,key,get service(){return service},get store(){return store},broker,ctx,connect,callback,setTime:n=>time=n,setRefresh:fn=>refresh=fn,connection:()=>store.get(key),restart:()=>{store.close();store=openCalendarDurableStore({directory});service=create()}}}
test('durable connection, independently established subscriptions and safe status',async t=>{const f=fixture(t);assert.equal((await f.service.status(f.ctx)).state,'disconnected');await f.callback(await f.connect());assert.equal((await f.service.status(f.ctx)).syncActive,false);await f.service.initializeManagedCalendar();await f.service.poll();assert.equal((await f.service.status(f.ctx)).syncActive,true);assert.ok(!JSON.stringify(await f.service.status(f.ctx)).includes('synthetic-access'));await f.service.disconnect(f.ctx);assert.equal((await f.service.status(f.ctx)).syncActive,false)});
test('disconnect fences pending callback and preserves owner isolation',async t=>{const f=fixture(t),state=await f.connect();await f.service.disconnect(f.ctx);await assert.rejects(f.callback(state));await assert.rejects(f.service.status({ownerId:'other'}));assert.equal((await f.service.status(f.ctx)).state,'disconnected')});
test('wrong binding consumes state and cannot replay',async t=>{const f=fixture(t),state=await f.connect();await assert.rejects(f.service.callback({...f.ctx,session:'wrong',state,code:'synthetic-code'}));await assert.rejects(f.callback(state))});
test('ambiguous calendar creation is never automatically duplicated',async t=>{const f=fixture(t);await f.callback(await f.connect());let calls=0;f.broker.createCalendar=async()=>{calls++;throw Error('lost reply')};await assert.rejects(f.service.initializeManagedCalendar());await assert.rejects(f.service.initializeManagedCalendar());assert.equal(calls,1)});
test('refresh transport ambiguity preserves credentials',async t=>{const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);await assert.rejects(f.service.initializeManagedCalendar());assert.equal((await f.service.status(f.ctx)).state,'connected');assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');assert.equal(f.connection().refreshFailure.reason,'transport')});
test('reconnect does not report old-generation subscriptions as current',async t=>{const f=fixture(t);await f.callback(await f.connect());await f.service.initializeManagedCalendar();await f.service.poll();await f.service.disconnect(f.ctx);await f.callback(await f.connect());assert.equal((await f.service.status(f.ctx)).syncActive,false);await f.service.poll();assert.equal((await f.service.status(f.ctx)).syncActive,true)});
test('a new connect attempt fences an earlier tab without accepting its grant',async t=>{const f=fixture(t),old=await f.connect(),current=await f.connect();await assert.rejects(f.callback(old));await f.callback(current);assert.equal((await f.service.status(f.ctx)).state,'connected')});

const refreshed={access_token:'refreshed-access',token_type:'Bearer',expires_in:3600};
test('transport retry is durable, bounded and retains scopes/token when Google omits them',async t=>{
 const f=fixture(t);await f.callback(await f.connect());await f.service.initializeManagedCalendar();let calls=0;
 f.setRefresh(async()=>{calls++;throw Error('secret timeout')});f.setTime(5000000);
 await assert.rejects(f.service.poll());const state=f.store.get('poll-state');assert.equal(calls,1);assert.equal(state.failures,1);assert.ok(state.nextAt>=5060000&&state.nextAt<=5065000);
 f.restart();assert.deepEqual(await f.service.poll(),{skipped:true});assert.equal(calls,1);
 f.setTime(state.nextAt);f.setRefresh(async()=>{calls++;return refreshed});assert.deepEqual(await f.service.poll(),{synced:true});assert.equal(calls,2);assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');assert.equal(f.connection().credentials.scope,calendarScopes.join(' '));assert.equal(f.store.get('poll-state').failures,0);
});
test('expired refresh after restart can retry and late rejected response cannot erase successor',async t=>{
 const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);let resolve;
 f.setRefresh(()=>new Promise(r=>resolve=r));const pending=f.service.initializeManagedCalendar();await new Promise(r=>setImmediate(r));
 await assert.rejects(f.service.initializeManagedCalendar(),{code:'busy'});const oldLease=f.connection().refresh.lease;
 f.restart();f.setTime(5060000);f.setRefresh(async()=>refreshed);await f.service.initializeManagedCalendar();assert.equal(f.connection().refresh,null);assert.equal(f.connection().credentials.accessToken,'refreshed-access');
 resolve({error:'invalid_grant'});await assert.rejects(pending);assert.equal(f.connection().credentials.accessToken,'refreshed-access');assert.notEqual(f.connection().refresh?.lease,oldLease);
});
test('late success or failure after reconnect cannot replace or delete fresh credentials',async t=>{
 for(const result of [refreshed,{error:'invalid_grant'}]){
  const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);let resolve;f.setRefresh(()=>new Promise(r=>resolve=r));const pending=f.service.initializeManagedCalendar();await new Promise(r=>setImmediate(r));
  await f.callback(await f.connect());const generation=f.connection().generation;resolve(result);await assert.rejects(pending);assert.equal(f.connection().generation,generation);assert.equal(f.connection().credentials.accessToken,'synthetic-access');
 }
});
test('explicit rejected Google grant requires consent and retains safe diagnosis',async t=>{
 const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);f.setRefresh(async()=>({error:'invalid_grant',error_description:'synthetic-secret'}));await assert.rejects(f.service.initializeManagedCalendar(),{code:'reconnect_required'});assert.equal(f.connection().credentials,undefined);assert.equal(f.connection().state,'needs_consent');assert.deepEqual(f.connection().refreshFailure,{reason:'invalid_grant',at:5000000});
});

test('expired lease fences late replies even while its successor is in flight',async t=>{
 for(const late of [refreshed,{error:'invalid_grant'}]){
  const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);let resolveOld,resolveNew;
  f.setRefresh(()=>new Promise(r=>resolveOld=r));const old=f.service.initializeManagedCalendar();await new Promise(r=>setImmediate(r));
  f.setTime(5060000);f.setRefresh(()=>new Promise(r=>resolveNew=r));const next=f.service.initializeManagedCalendar();await new Promise(r=>setImmediate(r));const lease=f.connection().refresh.lease;
  assert.equal(f.connection().refreshFailure.reason,'lease_expired');resolveOld(late);await assert.rejects(old);assert.equal(f.connection().refresh.lease,lease);assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');
  resolveNew(refreshed);await next;assert.equal(f.connection().credentials.accessToken,'refreshed-access');
 }
});


test('callback commits grant before success; restart refreshes and persists rotated grant',async t=>{
 const f=fixture(t),exchange=f.broker.tokenExchange;
 f.broker.tokenExchange=async()=>({...await exchange(),refresh_token_expires_in:604800});
 // Broker methods were captured when service was built; recreate with the configured exchange.
 f.restart();await f.callback(await f.connect());
 assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');
 assert.equal(f.connection().grant.refreshExpiresAt,605800000);
 f.restart();assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');
 f.setTime(5000000);f.setRefresh(async input=>{assert.equal(input.refreshToken,'synthetic-refresh');return {...refreshed,refresh_token:'rotated-refresh'}});
 await f.service.initializeManagedCalendar();f.restart();
 const reader=spawnSync(process.execPath,['--input-type=module','-e',`import assert from 'node:assert/strict';import {openCalendarDurableStore} from ${JSON.stringify(new URL('../backend/calendar-durable-store.mjs',import.meta.url).href)};const s=openCalendarDurableStore({directory:process.argv[1]});assert.equal(s.get(process.argv[2]).credentials.refreshToken,'rotated-refresh');s.close();`,f.directory,f.key],{env:{},encoding:'utf8'});assert.equal(reader.status,0,reader.stderr);
 assert.equal(f.connection().credentials.refreshToken,'rotated-refresh');assert.equal(f.connection().grant.refreshCount,1);assert.equal(f.connection().grant.refreshExpiresAt,null);
 f.setTime(9000000);f.setRefresh(async input=>{assert.equal(input.refreshToken,'rotated-refresh');return refreshed});await f.service.poll();f.restart();
 assert.equal(f.connection().credentials.refreshToken,'rotated-refresh');assert.equal(f.connection().grant.refreshCount,2);
 assert.equal(f.connection().grant.connectedAt,1000000);assert.equal(f.connection().grant.lastRefreshAt,9000000);
 assert.ok(!JSON.stringify(await f.service.status(f.ctx)).includes('rotated-refresh'));
});
test('terminal grant rejection retains nonsecret lifetime diagnostics through restart',async t=>{
 const f=fixture(t);await f.callback(await f.connect());f.setTime(5000000);f.setRefresh(async()=>refreshed);await f.service.initializeManagedCalendar();
 f.setTime(9000000);f.setRefresh(async()=>({error:'invalid_grant'}));await assert.rejects(f.service.poll());f.restart();
 assert.equal(f.connection().credentials,undefined);assert.equal(f.connection().grant.connectedAt,1000000);assert.equal(f.connection().grant.lastRefreshAt,5000000);assert.equal(f.connection().grant.refreshCount,1);
 assert.equal(f.connection().refreshFailure.reason,'invalid_grant');assert.ok(!JSON.stringify(f.connection()).includes('synthetic-refresh'));
});
test('early Calendar 401 preserves grant and next bounded poll refreshes after restart',async t=>{
 const f=fixture(t);await f.callback(await f.connect());await f.service.initializeManagedCalendar();let calls=0;
 f.broker.listEvents=async()=>{calls++;throw Object.assign(Error('rejected'),{status:401})};
 await assert.rejects(f.service.poll());assert.equal(calls,1);assert.equal(f.connection().credentials.expiresAt,0);assert.equal(f.connection().credentials.refreshToken,'synthetic-refresh');
 const next=f.store.get('poll-state').nextAt;f.restart();assert.deepEqual(await f.service.poll(),{skipped:true});
 f.setTime(next);f.setRefresh(async()=>refreshed);f.broker.listEvents=async input=>{assert.equal(input.accessToken,'refreshed-access');return {items:[],nextSyncToken:'next'}};
 assert.deepEqual(await f.service.poll(),{synced:true});assert.equal(f.connection().grant.refreshCount,1);
});
test('late Calendar 401 cannot expire newly connected credentials',async t=>{
 const f=fixture(t);await f.callback(await f.connect());await f.service.initializeManagedCalendar();let reject;
 f.broker.listEvents=()=>new Promise((_,r)=>reject=r);const pending=f.service.poll();await new Promise(r=>setImmediate(r));
 await f.callback(await f.connect());const expires=f.connection().credentials.expiresAt;
 reject(Object.assign(Error('rejected'),{status:401}));await assert.rejects(pending);assert.equal(f.connection().credentials.expiresAt,expires);
});
test('401 creation rejection releases only its fenced pending creation for next refresh',async t=>{
 const f=fixture(t);await f.callback(await f.connect());f.broker.createCalendar=async()=>{throw Object.assign(Error('rejected'),{status:401})};
 await assert.rejects(f.service.initializeManagedCalendar());assert.equal(f.connection().creationPending,false);
 f.setRefresh(async()=>refreshed);f.broker.createCalendar=async input=>{assert.equal(input.accessToken,'refreshed-access');return {id:'managed-synthetic'}};
 await f.service.initializeManagedCalendar();assert.equal(f.connection().managedCalendarId,'managed-synthetic');
});

function exportFixture(t){
 let revision=1,event,failReadback=false,writes=0;
 const value={id:'task',title:'First',schedule:{date:'2026-12-17',time:'10:00',timezone:'UTC'},durationMinutes:30},published=[],reads=[];
 const f=fixture(t,{async invoke(name,input){
  if(name==='calendar_inventory')return {items:input.kind==='tasks'?[{value}]:[]};
  if(name==='calendar_current')return {record:{value,revision},revision};
  if(name==='calendar_changes')return {items:[],cursor:input.cursor};
  if(name==='calendar_cache_publish'){published.push(input);return {sequence:input.sequence,committed:true}}
  throw Error('unexpected '+name);
 }});
 f.broker.getEvent=async()=>{if(!event)throw Object.assign(Error('missing'),{status:404});return structuredClone(event)};
 f.broker.insertEvent=async input=>{assert.equal(input.calendarId,'managed-synthetic');writes++;event={...input.event,etag:'first',status:'confirmed'};return structuredClone(event)};
 f.broker.patchEvent=async input=>{assert.equal(input.calendarId,'managed-synthetic');assert.equal(input.etag,event.etag);writes++;event={...event,...input.event,etag:'updated'};return structuredClone(event)};
 f.broker.deleteEvent=async input=>{assert.equal(input.calendarId,'managed-synthetic');assert.equal(input.etag,event.etag);writes++;event={id:event.id,status:'cancelled'}};
 f.broker.listEvents=async ({calendarId})=>{reads.push(['feed',calendarId]);return {items:calendarId==='primary'||!event?[]:[structuredClone(event)],nextSyncToken:'token:'+reads.length}};
 f.broker.listWindow=async ({calendarId})=>{reads.push(['window',calendarId]);if(failReadback&&calendarId!=='primary'&&event?.etag==='updated')throw Error('readback_failed');return {items:calendarId!=='primary'&&event?.recurringEventId&&event.status!=='cancelled'?[structuredClone(event)]:[]}};
 f.restart();
 return {f,published,reads,seed:value=>event=value,writes:()=>writes,change:fn=>{fn(value);revision++},fail:flag=>failReadback=flag};
}
test('planner create, move and delete are visible in the same successful publication; idle poll has no readback',async t=>{
 const x=exportFixture(t),{f,reads,published}=x;
 await f.callback(await f.connect());
 await f.service.poll();
 const created=published.at(-1);
 assert.equal(created.metadata.syncActive,true);
 assert.equal(created.items[0]?.summary,'First');
 assert.equal(created.items[0]?.linked,true);
 assert.equal(reads.length,6);
 x.change(v=>v.schedule.time='11:00');f.setTime(f.store.get('poll-state').nextAt);
 await f.service.poll();assert.equal(published.at(-1).items[0]?.start.dateTime,'2026-12-17T11:00:00.000Z');
 x.change(v=>delete v.schedule);f.setTime(f.store.get('poll-state').nextAt);
 await f.service.poll();assert.deepEqual(published.at(-1).items,[]);
 const count=reads.length;f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.deepEqual(reads.slice(count),[['feed','primary'],['window','primary'],['feed','managed-synthetic'],['window','managed-synthetic']]);
 assert.equal(x.writes(),3);
});
test('failed post-export window does not advance freshness; retry reads back without replaying the write',async t=>{
 const x=exportFixture(t),{f,published}=x;
 await f.callback(await f.connect());await f.service.poll();
 const lastSyncAt=published.at(-1).metadata.lastSyncAt;
 x.change(v=>v.title='Second');x.fail(true);f.setTime(f.store.get('poll-state').nextAt);
 await assert.rejects(f.service.poll(),/readback_failed/);
 assert.equal(published.at(-1).metadata.syncActive,false);
 assert.equal(published.at(-1).metadata.lastSyncAt,lastSyncAt);
 assert.equal(published.at(-1).items[0]?.summary,'First');
 assert.equal(x.writes(),2);
 x.fail(false);f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(published.at(-1).items[0]?.summary,'Second');
 assert.equal(x.writes(),2);
});

test('Calendar draft writes refresh expanded recurring exceptions from Google',async t=>{
 const x=exportFixture(t),{f,published,reads}=x;
 x.change(v=>delete v.schedule);
 const event={id:'exception',recurringEventId:'series',status:'confirmed',etag:'original',summary:'Before',start:{dateTime:'2026-12-17T10:00:00Z'},end:{dateTime:'2026-12-17T10:30:00Z'}};
 f.setTime(Date.parse('2026-12-17T09:00:00Z'));
 x.seed(event);await f.callback(await f.connect());await f.service.poll();
 const count=reads.length;
 await f.service.editEvent({...f.ctx,role:'managed',operation:'update',id:event.id,etag:event.etag,event:{...event,summary:'After'}});
 f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.deepEqual(published.at(-1).items.map(i=>[i.id,i.summary,i.recurring]),[['exception','After',true]]);
 assert.deepEqual(published.at(-1).drafts,[]);
 assert.deepEqual(reads.slice(count).slice(-2),[['feed','managed-synthetic'],['window','managed-synthetic']]);
 assert.equal(reads.length-count,6);
 assert.equal(x.writes(),1);
});

for(const operation of ['update','delete'])test('stale expanded '+operation+' is not fresh after receipt or restart',async t=>{
 const x=exportFixture(t),{f,published}=x;
 x.change(v=>delete v.schedule);
 const event={id:'exception',recurringEventId:'series',status:'confirmed',etag:'original',summary:'Before',start:{dateTime:'2026-12-17T10:00:00Z'},end:{dateTime:'2026-12-17T10:30:00Z'}};
 f.setTime(Date.parse('2026-12-17T09:00:00Z'));x.seed(event);await f.callback(await f.connect());await f.service.poll();
 const lastSyncAt=published.at(-1).metadata.lastSyncAt;
 const next=()=>{f.setTime(f.store.get('poll-state').nextAt);return f.service.poll()};
 await f.service.editEvent({...f.ctx,role:'managed',operation,id:event.id,etag:event.etag,event:{...event,start:{dateTime:'2027-03-01T10:00:00Z'},end:{dateTime:'2027-03-01T10:30:00Z'}}});
 const listWindow=f.broker.listWindow;
 f.broker.listWindow=async input=>input.calendarId==='primary'?listWindow(input):{items:[structuredClone(event)]};
 const stale=async()=>{await assert.rejects(next(),/unverified_write/);assert.equal(published.at(-1).metadata.syncActive,false);assert.equal(published.at(-1).metadata.lastSyncAt,lastSyncAt);assert.equal(x.writes(),1)};
 await stale();f.restart();await stale();
 f.broker.listWindow=async input=>input.calendarId==='primary'?listWindow(input):{items:[]};
 f.restart();await next();
 assert.deepEqual(published.at(-1).items,[]);
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(x.writes(),1);
});

test('stale feed and concurrent lifecycle publication leave the prior success inactive; a newer provider version can recover',async t=>{
 const x=exportFixture(t),{f,published}=x;
 await f.callback(await f.connect());await f.service.poll();
 const old=published.at(-1),list=f.broker.listEvents;
 let entered,release;
 const ready=new Promise(resolve=>entered=resolve);
 const hold=new Promise(resolve=>release=resolve);
 f.broker.listEvents=async input=>{
  if(input.calendarId==='managed-synthetic'&&x.writes()===2){entered();await hold;return {items:[],nextSyncToken:'stale-but-valid'}}
  return list(input);
 };
 f.restart();
 x.change(v=>v.title='Second');f.setTime(f.store.get('poll-state').nextAt);
 const poll=assert.rejects(f.service.poll(),/unverified_write/);
 await ready;
 try{
  await f.service.editEvent({...f.ctx,role:'managed',operation:'create',event:{summary:'A draft',start:{dateTime:'2026-12-17T12:00:00Z'},end:{dateTime:'2026-12-17T12:30:00Z'}}});
  assert.equal(published.at(-1).metadata.syncActive,false);
  assert.equal(published.at(-1).metadata.lastSyncAt,old.metadata.lastSyncAt);
 }finally{release()}
 await poll;
 assert.equal(published.at(-1).metadata.syncActive,false);
 assert.equal(published.at(-1).items[0].summary,'First');
 assert.equal(x.writes(),2);
 const provider=await f.broker.getEvent({});
 // The unrelated queued create must not affect the linked event in this fixture.
 const outbox=f.store.get('event-outbox');
 f.store.transaction(tx=>{for(const draft of Object.values(outbox))draft.state='error';tx.set('event-outbox',outbox)});
 x.seed({...provider,summary:'Newer external edit',etag:'external'});
 f.broker.listEvents=list;f.restart();
 f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(published.at(-1).items[0].summary,'Newer external edit');
 assert.equal(x.writes(),2);
});

for(const [operation,method] of [['create','insertEvent'],['update','patchEvent'],['delete','deleteEvent']])test('ambiguous draft '+operation+' reconciles across restart without duplicate dispatch',async t=>{
 const x=exportFixture(t),{f,published}=x;
 x.change(v=>delete v.schedule);
 const original={id:'standalone',status:'confirmed',etag:'original',summary:'Before',start:{dateTime:'2026-12-17T10:00:00Z'},end:{dateTime:'2026-12-17T10:30:00Z'}};
 if(operation!=='create')x.seed(original);
 await f.callback(await f.connect());await f.service.poll();
 const event={...original,summary:'After'};
 const {id}=await f.service.editEvent({...f.ctx,role:'managed',operation,id:original.id,etag:original.etag,event});
 const dispatch=f.broker[method],get=f.broker.getEvent,list=f.broker.listEvents;
 let hide=false;
 f.broker[method]=async input=>{await dispatch(input);hide=true;if(operation==='update')return {id:'invalid'};throw Error('lost_reply')};
 f.broker.getEvent=async input=>{if(!hide)return get(input);if(operation!=='create')return original;throw Object.assign(Error('stale_404'),{status:404})};
 f.broker.listEvents=async input=>hide&&input.calendarId!=='primary'?{items:operation==='create'?[]:[original],nextSyncToken:'stale'}:list(input);
 f.restart();
 const next=()=>{f.setTime(f.store.get('poll-state').nextAt);return f.service.poll()};
 await assert.rejects(next(),/lost_reply|invalid_write_receipt/);assert.equal(x.writes(),1);
 f.restart();await assert.rejects(next(),/unverified_write/);assert.equal(x.writes(),1);
 assert.equal(published.at(-1).metadata.syncActive,false);
 hide=false;f.restart();await next();await next();
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(published.at(-1).items.find(i=>i.id===id)?.summary,operation==='delete'?undefined:'After');
 assert.deepEqual(published.at(-1).drafts,[]);
 assert.equal(x.writes(),1);
});

test('unchanged planner mapping adds no reads beyond the ordinary poll and reconciliation',async t=>{
 const x=exportFixture(t),{f,reads}=x;
 const get=f.broker.getEvent;let points=0;
 f.broker.getEvent=async input=>{points++;return get(input)};f.restart();
 await f.callback(await f.connect());await f.service.poll();
 const start=reads.length,before=points;
 f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.deepEqual(reads.slice(start),[['feed','primary'],['window','primary'],['feed','managed-synthetic'],['window','managed-synthetic']]);
 assert.equal(points-before,1);
 assert.equal(x.writes(),1);
});

test('draft already visible at Google adds no verification calls',async t=>{
 const x=exportFixture(t),{f,reads,published}=x;
 x.change(v=>delete v.schedule);
 await f.callback(await f.connect());await f.service.poll();
 const event={summary:'Already applied',start:{dateTime:'2026-12-17T10:00:00Z'},end:{dateTime:'2026-12-17T10:30:00Z'}};
 const {id}=await f.service.editEvent({...f.ctx,role:'managed',operation:'create',event});
 x.seed({...event,id,status:'confirmed',etag:'existing'});
 const get=f.broker.getEvent;let points=0;
 f.broker.getEvent=async input=>{points++;return get(input)};f.restart();
 const count=reads.length;
 f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.equal(reads.length-count,4);assert.equal(points,1);assert.equal(x.writes(),0);
 assert.deepEqual(published.at(-1).drafts,[]);
});

test('an unresolved write with consistent evidence of no effect can retry after the grace period',async t=>{
 const x=exportFixture(t),{f}=x;
 x.change(v=>delete v.schedule);
 const prior={id:'standalone',status:'confirmed',etag:'original',summary:'Before',start:{dateTime:'2026-12-17T10:00:00Z'},end:{dateTime:'2026-12-17T10:30:00Z'}};
 x.seed(prior);await f.callback(await f.connect());await f.service.poll();
 await f.service.editEvent({...f.ctx,role:'managed',operation:'update',id:prior.id,etag:prior.etag,event:{...prior,summary:'After'}});
 const dispatch=f.broker.patchEvent;
 f.broker.patchEvent=async()=>{throw Error('transport_before_apply')};f.restart();
 f.setTime(f.store.get('poll-state').nextAt);await assert.rejects(f.service.poll(),/transport_before_apply/);
 const at=f.store.get('poll-state').verification[prior.id].at;
 f.broker.patchEvent=dispatch;f.restart();
 f.setTime(at+5*60000);await f.service.poll();assert.equal(x.writes(),0);
 f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();assert.equal(x.writes(),1);
});

test('lifecycle publication and restart retain the exact verified items after a draft receipt',async t=>{
 const x=exportFixture(t),{f,published}=x;
 x.change(v=>delete v.schedule);
 const start={dateTime:'2026-12-17T10:00:00Z'},end={dateTime:'2026-12-17T10:30:00Z'};
 const event={id:'exception',recurringEventId:'series',status:'confirmed',etag:'original',summary:'Before',start,end};
 f.setTime(Date.parse('2026-12-17T09:00:00Z'));x.seed(event);
 let primary={id:'primary-original',status:'confirmed',summary:'Primary before',start,end};
 const list=f.broker.listEvents;
 f.broker.listEvents=async input=>input.calendarId==='primary'?{items:[primary],nextSyncToken:'primary'}:list(input);
 let enter,release,fail=true;
 const entered=new Promise(resolve=>enter=resolve),hold=new Promise(resolve=>release=resolve);
 const window=f.broker.listWindow;
 f.broker.listWindow=async input=>{
  if(input.calendarId==='managed-synthetic'&&x.writes()&&fail){enter();await hold;throw Error('readback_failed')}
  return window(input);
 };
 f.restart();await f.callback(await f.connect());await f.service.poll();
 const verified=published.at(-1);
 await f.service.editEvent({...f.ctx,role:'managed',operation:'update',id:event.id,etag:event.etag,event:{...event,summary:'Unverified receipt'}});
 const next=()=>{f.setTime(f.store.get('poll-state').nextAt);return f.service.poll()};
 primary={...primary,summary:'Primary changed'};
 const running=assert.rejects(next(),/readback_failed/);
 await entered;
 try{
  const {id}=await f.service.editEvent({...f.ctx,role:'managed',operation:'create',event:{summary:'Separate draft',start,end}});
  const latest=published.at(-1);
  assert.deepEqual(latest.items,verified.items);
  assert.equal(latest.metadata.syncActive,false);
  assert.equal(latest.metadata.lastSyncAt,verified.metadata.lastSyncAt);
  assert.equal(latest.drafts[0]?.id,id);
  // Remove the synthetic extra operation so only the receipt under test dispatches.
  f.store.transaction(tx=>{const outbox=tx.get('event-outbox');delete outbox[id];tx.set('event-outbox',outbox)});
 }finally{release();await running}
 assert.deepEqual(published.at(-1).items,verified.items);
 assert.equal(published.at(-1).metadata.syncActive,false);
 f.restart();
 assert.deepEqual(await f.service.poll(),{skipped:true});
 assert.deepEqual(published.at(-1).items,verified.items);
 assert.deepEqual((await f.service.events(f.ctx)).items,verified.items);
 fail=false;await next();
 assert.deepEqual(published.at(-1).items.map(i=>i.summary),['Primary changed','Unverified receipt']);
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(x.writes(),1);
});

test('failed first poll exposes no provider items until successful verification',async t=>{
 const x=exportFixture(t),{f,published}=x;
 const listWindow=f.broker.listWindow;
 let fail=true;
 f.broker.listWindow=async input=>{
  if(fail&&x.writes()&&input.calendarId!=='primary')throw Error('first_readback_failed');
  return listWindow(input);
 };
 f.restart();await f.callback(await f.connect());
 await assert.rejects(f.service.poll(),/first_readback_failed/);
 const failed=published.at(-1);
 assert.deepEqual(failed.items,[]);
 assert.equal(failed.metadata.available,false);
 assert.equal(failed.metadata.lastSyncAt,null);
 f.restart();await f.service.poll();assert.deepEqual(published.at(-1).items,[]);
 fail=false;f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.deepEqual(published.at(-1).items.map(i=>i.summary),['First']);
 assert.equal(published.at(-1).metadata.available,true);
 assert.equal(x.writes(),1);
});

test('an older worker success cannot bless either legacy working data or a leftover verified projection',async t=>{
 const x=exportFixture(t),{f,published}=x;
 await f.callback(await f.connect());await f.service.poll();
 f.store.transaction(tx=>{
  // An older worker replaces poll state without the new projection marker.
  const {projection,...legacy}=tx.get('poll-state');tx.set('poll-state',legacy);
 });
 f.restart();
 assert.equal((await f.service.status(f.ctx)).syncActive,false);
 assert.deepEqual(await f.service.poll(),{skipped:true});
 assert.deepEqual(published.at(-1).items,[]);
 assert.equal(published.at(-1).metadata.available,false);
 const list=f.broker.listEvents;
 f.broker.listEvents=async input=>{assert.equal(input.syncToken,undefined);return list(input)};
 f.restart();f.setTime(f.store.get('poll-state').nextAt);await f.service.poll();
 assert.deepEqual(published.at(-1).items.map(i=>i.summary),['First']);
 assert.equal(published.at(-1).metadata.syncActive,true);
 assert.equal(x.writes(),1);
});
