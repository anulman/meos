// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import {compareCalendar} from './calendar-delta.mjs'
const time=Date.parse('2026-12-15T17:00Z'),timezone='America/Toronto'
const event={id:'a',role:'primary',summary:'private',description:'private',selfResponseStatus:'accepted',eventStatus:'confirmed',start:{dateTime:'2026-12-15T20:30:00Z'},end:{dateTime:'2026-12-15T21:30:00Z'}}
const read=(items,previous,extra={},at=time)=>compareCalendar({time:at,timezone,previous,snapshot:{generation:'g',available:true,syncActive:true,status:'fresh',windowStart:'2026-11-01',windowEnd:'2027-02-01',items,...extra}})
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
