// SPDX-License-Identifier: Apache-2.0
// Pass complete, fresh list_calendar_events pages from one owner to this reducer.
// Persist state privately per owner. A missing event is not proof of cancellation.
export function compareCalendar({snapshot,previous,time,timezone}){
 const date=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'})
 const local=t=>date.format(new Date(t))
 const day=local(time),end=new Date(Date.parse(day+'T12:00:00Z')+6*86400000).toISOString().slice(0,10)
 const request={period:{start:day,end},timezone,limit:250}
 if(!snapshot)return {request}
 const s=snapshot
 if(!s.available||!s.syncActive||s.status!=='fresh'||s.nextCursor||!Array.isArray(s.items)||!s.generation||
    !(Date.parse(s.windowStart)<=Date.parse(day)-86400000&&Date.parse(s.windowEnd)>=Date.parse(end)+2*86400000))
  return {request,state:previous,incomplete:true,changes:[]}
 const items=s.items.filter(e=>e.role==='primary'&&e.selfResponseStatus!=='declined'&&e.eventStatus!=='cancelled')
  .map(e=>({id:e.id,start:e.start.dateTime??e.start.date,end:e.end.dateTime??e.end.date,rsvp:e.selfResponseStatus,status:e.eventStatus}))
 const state={day,end,timezone,items,generation:s.generation}
 const changes=[]
 if(!previous||previous.timezone!==timezone||previous.generation!==state.generation||previous.end<day||day<previous.day)return {request,state,changes}
 const active=e=>e.end.length===10?e.end>day:Date.parse(e.end)>time
 const old=new Map(previous.items.map(e=>[e.id,e])),current=new Map(items.map(e=>[e.id,e]))
 for(const e of items){
  const before=old.get(e.id)
  if(!before){
   if(active(e)&&(e.start.length===10?e.start:local(e.start))<=previous.end)changes.push({kind:'added',after:e})
  }else if((active(before)||active(e))&&['start','end','rsvp','status'].some(k=>before[k]!==e[k]))changes.push({kind:'changed',before,after:e})
 }
 for(const e of previous.items)if(active(e)&&!current.has(e.id))changes.push({kind:'left-view',before:e})
 return {request,state,changes}
}
