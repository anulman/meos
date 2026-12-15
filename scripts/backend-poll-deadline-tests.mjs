// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import {createNotificationHost} from '../backend/notification-host.mjs'
test('empty poll returns its last result without starting another request at the deadline',async()=>{
 const origin='https://localhost'
 let calls=0
 const handle=createNotificationHost({origin,upstream:async()=>{calls++;return Response.json({items:[]})}})
 const res=await handle(new Request(origin+'/api/meos/agent/poll',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer synthetic'},body:'{"waitMs":100}'}))
 assert.equal(res.status,200)
 assert.deepEqual(await res.json(),{items:[]})
 assert.equal(calls,1)
})
