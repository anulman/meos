// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import {compareCalendar} from './calendar-delta.mjs'
const time=Date.parse('2026-12-15T17:00Z'),timezone='America/Toronto'
const event={id:'a',role:'primary',summary:'private',description:'private',selfResponseStatus:'accepted',eventStatus:'confirmed',start:{dateTime:'2026-12-15T20:30:00Z'},end:{dateTime:'2026-12-15T21:30:00Z'}}
const compare=(snapshot,previous,at=time)=>compareCalendar({time:at,timezone,previous,snapshot})
const page=(items,extra={},at=time,cursor=null)=>({
 request:{...compare(undefined,undefined,at).request,cursor},
 response:{generation:'g',sequence:1,available:true,syncActive:true,status:'fresh',windowStart:'2026-11-01',windowEnd:'2027-02-01',items,...extra}
})
const read=(items,previous,extra={},at=time)=>compare({pages:[page(items,extra,at)]},previous,at)
const assertIncomplete=(snapshot,state)=>{
 const result=compare(snapshot,state)
 assert.equal(result.state,state)
 assert.equal(result.incomplete,true)
 assert.deepEqual(result.changes,[])
}
test('baseline, move, duplicate, removal; no private descriptions',()=>{
 const initial=read([event])
 assert.equal(initial.changes.length,0)
 assert.ok(!JSON.stringify(initial.state).includes('private'))
 const moved={...event,start:event.end,end:{dateTime:'2026-12-15T22:30:00Z'}}
 const update=read([moved],initial.state)
 assert.deepEqual(update.changes.map(x=>x.kind),['changed'])
 assert.equal(read([moved],update.state).changes.length,0)
 assert.equal(read([],update.state).changes[0].kind,'left-view')
})
test('partial pages, stale state and account changes do not cause mass removals',()=>{
 const {state}=read([event])
 for(const bad of [{status:'stale'},{nextCursor:'p'},{available:false},{windowEnd:null}]){
  const r=read([],state,bad);assert.equal(r.state,state);assert.ok(r.incomplete);assert.deepEqual(r.changes,[])
 }
 assert.deepEqual(read([],state,{generation:'new'}).changes,[])
})
test('rollover, past, declined and managed events are quiet; new all-day events count',()=>{
 const {state}=read([event])
 const all={...event,id:'b',start:{date:'2026-12-22'},end:{date:'2026-12-23'}}
 assert.deepEqual(read([all],state,{},time+86400000).changes,[])
 assert.equal(read([{...all,start:{date:'2026-12-21'}}],state,{},time+86400000).changes[0].kind,'added')
 assert.deepEqual(read([{...event,role:'managed'},{...event,selfResponseStatus:'declined'}],read([]).state).changes,[])
})

test('a terminal response is not proof of a complete read',()=>{
 const {state}=read([event])
 const last=page([],{},time,'p')
 assertIncomplete(last.response,state)
 assertIncomplete({complete:true,...last.response},state)
 assertIncomplete({pages:[last]},state)
 const noCursor=page([])
 delete noCursor.request.cursor
 assertIncomplete({pages:[noCursor]},state)
 assertIncomplete({pages:[]},state)
})
test('only a contiguous first-to-last read of the requested snapshot is accepted',()=>{
 const {state}=read([event])
 const first=page([event],{nextCursor:'p'})
 const middle=page([{...event,id:'b'}],{nextCursor:'q'},time,'p')
 const final=page([{...event,id:'c'}],{},time,'q')
 const valid=compare({pages:[first,middle,final]},state)
 assert.deepEqual(valid.state.items.map(e=>e.id),['a','b','c'])
 assert.deepEqual(valid.changes.map(c=>c.kind),['added','added'])
 for(const pages of [
  [first], [first,middle], [first,final], [middle,final], [first,final,middle],
  [first,{...middle,response:{...middle.response,nextCursor:'p'}},final],
  [first,{...middle,response:{...middle.response,nextCursor:''}},final],
  [first,{...middle,response:{...middle.response,status:'stale'}},final],
  [first,{...middle,response:{...middle.response,generation:'new'}},final],
  [first,{...middle,response:{...middle.response,sequence:2}},final],
  [first,middle,{...final,request:{...final.request,timezone:'UTC'}}],
  [first,middle,{...final,request:{...final.request,period:{...final.request.period,end:'2026-12-22'}}}],
  [page([]),final]
 ])assertIncomplete({pages},state)
})
