// SPDX-License-Identifier: Apache-2.0
// Pass snapshot: {pages: [{request, response}, ...]} from one owner's list_calendar_events read.
// Record the actual request with cursor: null for the first page (omit it on the wire).
// Persist state privately per owner. A missing event is not proof of cancellation.
function completeRead(pages,{period,timezone}){
 if(!Array.isArray(pages)||!pages.length)return
 const items=[],seen=new Set()
 const {generation,sequence}=pages[0]?.response??{}
 if(typeof generation!=='string'||!generation||!Number.isSafeInteger(sequence)||sequence<1)return
 const min=Date.parse(period.start)-86400000,max=Date.parse(period.end)+2*86400000
 let cursor=null
 for(const [i,page] of pages.entries()){
  const {request,response}=page??{}
  if(request?.cursor!==cursor||request.timezone!==timezone||
     request.period?.start!==period.start||request.period.end!==period.end)return
  if(!response||response.generation!==generation||response.sequence!==sequence||
     response.available!==true||response.syncActive!==true||response.status!=='fresh'||!Array.isArray(response.items)||
     !(Date.parse(response.windowStart)<=min&&Date.parse(response.windowEnd)>=max))return
  const {nextCursor}=response
  if(i===pages.length-1){
   if(nextCursor!==undefined)return
  }else{
   if(typeof nextCursor!=='string'||!nextCursor||seen.has(nextCursor))return
   seen.add(nextCursor)
   cursor=nextCursor
  }
  items.push(...response.items)
 }
 return {generation,items}
}
export function compareCalendar({snapshot,previous,time,timezone}){
 const date=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'})
 const local=t=>date.format(new Date(t))
 const day=local(time),end=new Date(Date.parse(day+'T12:00:00Z')+6*86400000).toISOString().slice(0,10)
 const request={period:{start:day,end},timezone,limit:250}
 if(snapshot===undefined)return {request}
 const s=completeRead(snapshot?.pages,request)
 if(!s)return {request,state:previous,incomplete:true,changes:[]}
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
