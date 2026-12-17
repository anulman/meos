// SPDX-License-Identifier: Apache-2.0
// Sole Google update transport. A complete collection and its next sync token
// commit together. Partial pages never replace a visible snapshot.
import {createHash,randomUUID} from 'node:crypto';
const valid=value=>typeof value==='string'&&value.length>0&&value.length<=16384;
const live=e=>e&&e.status!=='cancelled'?e:null;
const instant=v=>v?.dateTime?Date.parse(v.dateTime):Date.parse(v?.date);
const version=e=>{e=live(e);return e?createHash('sha256').update(JSON.stringify([
 e.etag??null,e.status,e.summary??'',e.description??'',e.location??'',instant(e.start),instant(e.end),e.recurringEventId??null
])).digest('hex'):null};
// A stale point response immediately after an ambiguous dispatch does not
// establish non-application. After this grace period, consistent no-effect
// evidence releases the ID to the existing stable-ID / If-Match reconciliation.
const graceMs=5*60000;
export function createCalendarPolling({store,broker,connection,connectionKey,accessToken,initialize,flush=async()=>{},now=Date.now,random=Math.random,readbackMs=60000}) {
 const stateKey='poll-state',snapshotKey=role=>'snapshot:'+role;
 function status(c=connection(),reader=store) {
  const s=reader.get(stateKey);
  return {syncActive:!!c.credentials&&s?.generation===c.generation&&!!s.projection&&s.lastSuccess!==undefined&&!s.failed&&!s.lock&&!Object.keys(s.verification??{}).length,lastSyncAt:s?.generation===c.generation?s.lastSuccess??null:null,nextSyncAt:s?.generation===c.generation?s.nextAt??null:null,syncError:s?.generation===c.generation&&s.failed?'retrying':null};
 }
 async function poll() {
  const time=now(),c=connection();if(!c.credentials)return {skipped:true};
  const generation=c.generation,holder=randomUUID();
  const claimed=store.transaction(tx=>{const current=tx.get(connectionKey);if(current?.generation!==generation||!current.credentials)return false;const s=tx.get(stateKey)??{};if(s.generation===generation&&s.lock?.until>time)return false;if(s.generation===generation&&s.nextAt>time)return false;tx.set(stateKey,{...(s.generation===generation?s:{}),generation,lock:{holder,until:time+30000}});return true});
  if(!claimed)return {skipped:true};
  function fenced(tx){const current=tx.get(connectionKey),s=tx.get(stateKey);if(current?.generation!==generation||!current.credentials||s?.lock?.holder!==holder||s.lock.until<=now())throw Error('poll_fenced');return s}
  function renew(){store.transaction(tx=>{const s=fenced(tx);s.lock.until=now()+30000;tx.set(stateKey,s)})}
  async function providerRead(method,input,budget){
   budget?.check();renew();const token=await accessToken(budget?.signal);budget?.check();renew();
   const result=await broker[method]({...input,accessToken:token,signal:budget?.signal});
   budget?.check();if(budget)renew();return result;
  }
  async function withinBudget(operation){
   const controller=new AbortController(),deadline=now()+readbackMs,error=Error('readback_deadline');let timer;
   const check=()=>{if(controller.signal.aborted||now()>=deadline)throw error};
   try{return await Promise.race([new Promise((_,reject)=>{timer=setTimeout(()=>{reject(error);controller.abort(error)},readbackMs)}),operation({signal:controller.signal,check})])}
   finally{clearTimeout(timer);controller.abort(error)}
  }
  async function readSnapshot(calendarId,previous,budget){
    const read=(method,input)=>providerRead(method,{...input,calendarId},budget);
    let syncToken=previous?.generation===generation&&previous.attendanceVersion===1?previous.syncToken:undefined,recovered=false;
    for(;;){
     let pageToken;const pages=new Set(),events=new Map(syncToken?Object.entries(previous.events):[]);let finalToken;
     try {
      do {
       const page=await read('listEvents',{syncToken,pageToken});
       if(!Array.isArray(page?.items)||page.items.length>2500)throw Error('invalid_page');
       for(const event of page.items){if(!valid(event?.id)||!['confirmed','tentative','cancelled'].includes(event.status))throw Error('invalid_event');events.set(event.id,Object.fromEntries(['id','etag','status','summary','description','location','start','end','recurrence','recurringEventId','originalStartTime','updated','extendedProperties','attendees'].filter(k=>event[k]!==undefined).map(k=>[k,event[k]])))}
       if(events.size>100000)throw Error('collection_limit');
       pageToken=page.nextPageToken;
       if(pageToken!==undefined){if(!valid(pageToken)||pages.has(pageToken)||pages.size>=10000||page.nextSyncToken!==undefined)throw Error('invalid_pagination');pages.add(pageToken)}
       else {if(!valid(page.nextSyncToken))throw Error('missing_sync_token');finalToken=page.nextSyncToken}
      }while(pageToken!==undefined);
     }catch(error){if(error.status===410&&syncToken&&!recovered){syncToken=undefined;recovered=true;continue}throw error}
     // Expand recurrence through Google's own timezone/exception engine for the
     // planner's current/next-week views, without restricting the full import.
     let expanded=[],windowStart=null,windowEnd=null;
     if(broker.listWindow){
      const timeMin=new Date(now()-32*86400000).toISOString(),timeMax=new Date(now()+64*86400000).toISOString();let pageToken;const seen=new Set();windowStart=timeMin;windowEnd=timeMax;
      do{const page=await read('listWindow',{timeMin,timeMax,pageToken});if(!Array.isArray(page?.items))throw Error('invalid_window');expanded.push(...page.items);if(expanded.length>100000)throw Error('window_limit');pageToken=page.nextPageToken;if(pageToken!==undefined){if(!valid(pageToken)||seen.has(pageToken)||seen.size>=10000)throw Error('invalid_window_page');seen.add(pageToken)}}while(pageToken!==undefined);
     }
     return {generation,calendarId,attendanceVersion:1,syncToken:finalToken,events:Object.fromEntries(events),expanded,windowStart,windowEnd,revision:(previous?.revision??0)+1,updatedAt:now()};
    }
  }
  // Publish no in-flight working snapshot as fresh. Keep the verification
  // records with the lease state so old stores and older workers need no migration.
  const record=(id,entry)=>store.transaction(tx=>{
   const s=fenced(tx),checks=new Map(Object.entries(s.verification??{})),previous=checks.get(id);
   if(entry)checks.set(id,entry);else checks.delete(id);
   s.verification=Object.fromEntries(checks);tx.set(stateKey,s);return previous;
  });
  async function verifyWrites(snapshot,checks,budget){
   const expanded=new Map();
   for(const event of snapshot.expanded)if(checks.has(event?.id)&&live(event)){
    const matches=expanded.get(event.id)??[];matches.push(event);expanded.set(event.id,matches);
   }
   for(const [id,check] of checks){
    const candidate=live(Object.hasOwn(snapshot.events,id)?snapshot.events[id]:null),fingerprint=version(candidate);
    const matches=expanded.get(id)??[];
    const inWindow=candidate?.recurringEventId&&snapshot.windowStart&&
     instant(candidate.start)<Date.parse(snapshot.windowEnd)&&instant(candidate.end)>Date.parse(snapshot.windowStart);
    if(inWindow?matches.length!==1||version(matches[0])!==fingerprint:matches.length)throw Error('unverified_write');
    // A receipt is sufficient when both projections reflect it. An authoritative
    // point read can instead corroborate a later external edit (or an uncertain write).
    if(check.confirmed&&fingerprint===check.expected)continue;
    if(fingerprint===check.prior&&(check.confirmed||now()<check.at+graceMs))throw Error('unverified_write');
    if(!candidate&&check.kind!=='delete'&&now()<check.at+graceMs)throw Error('unverified_write');
    if(check.updated&&candidate&&Date.parse(candidate.updated)<check.updated)throw Error('unverified_write');
    let authoritative;
    try{authoritative=await providerRead('getEvent',{calendarId:snapshot.calendarId,eventId:id},budget)}
    catch(e){if(![404,410].includes(e.status))throw e}
    if((authoritative&&authoritative.id!==id)||version(authoritative)!==fingerprint)throw Error('unverified_write');
   }
  }
  try {
   renew();const managed=await initialize();
   const run=store.get(stateKey);
   // A pre-upgrade or rolled-back worker has no committed projection marker.
   // Rebuild from the provider rather than inheriting its mutable overlay/token.
   const baseline=role=>{const snapshot=store.get(snapshotKey(role));return run.projection?snapshot:{...snapshot,syncToken:undefined}};
   const primary=await readSnapshot('primary',baseline('primary'));
   store.transaction(tx=>{fenced(tx);tx.set(snapshotKey('primary'),primary)});
   const carried=new Map(Object.entries(run.verification??{}));
   const previous=baseline('managed');
   // Rebase a retry on a full feed: a valid token returned by a lagging
   // incremental response is not evidence that it will replay the missed change.
   const before=carried.size?await withinBudget(budget=>readSnapshot(managed,{...previous,syncToken:undefined},budget)):await readSnapshot(managed,previous);
   store.transaction(tx=>{fenced(tx);tx.set(snapshotKey('managed'),before)});
   let attemptedWrite=false;
   await flush({renew,fenced,generation,blocked:id=>carried.has(id),async write({id,prior,kind},operation){
    if(!valid(id))throw Error('invalid_write_id');
    const entry={prior:version(prior),kind,at:now()};
    const previous=record(id,entry);
    attemptedWrite=true;
    let result;
    try{result=await operation()}catch(e){
     if([400,401,403,404,409,410,412,422].includes(e.status)&&!e.retryable)record(id,previous);
     throw e;
    }
    const validReceipt=result?.id===id&&['confirmed','tentative','cancelled'].includes(result.status)&&!!result.etag;
    if(kind==='delete'||validReceipt)record(id,{...entry,confirmed:true,expected:kind==='delete'?null:version(result),updated:Date.parse(result?.updated)||null});
    return result;
   }});
   const checks=new Map(Object.entries(store.get(stateKey)?.verification??{}));
   const after=attemptedWrite||checks.size?await withinBudget(async budget=>{
    const snapshot=attemptedWrite?await readSnapshot(managed,before,budget):before;
    await verifyWrites(snapshot,checks,budget);budget.check();return attemptedWrite?snapshot:null;
   }):null;
   store.transaction(tx=>{
    fenced(tx);
    if(after){const current=tx.get(snapshotKey('managed'));tx.set(snapshotKey('managed'),{...after,revision:current.revision+1})}
    // Only the provider reads, never the mutable draft receipt overlay, become
    // public. Both calendars and the success marker commit or roll back together.
    tx.set('verified:primary',{...primary,projection:holder});
    tx.set('verified:managed',{...(after??before),projection:holder});
    tx.set(stateKey,{generation,projection:holder,lastSuccess:now(),failures:0,failed:false,nextAt:now()+60000+Math.floor(random()*10001)-5000});
   });
   return {synced:true};
  }catch(error){
   store.transaction(tx=>{const s=tx.get(stateKey);if(s?.lock?.holder!==holder)return;const failures=Math.min((s.failures??0)+1,10);tx.set(stateKey,{...s,lock:null,failed:true,failures,nextAt:now()+Math.min(900000,60000*2**(failures-1))+Math.floor(random()*5001)})});
   throw error;
  }
 }
 return {poll,status};
}
