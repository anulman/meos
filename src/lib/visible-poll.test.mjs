// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {startVisiblePoll} from './visible-poll.ts'

class Visibility extends EventTarget {
 hidden = false
 setHidden(hidden) {
  this.hidden = hidden
  this.dispatchEvent(new Event('visibilitychange'))
 }
}

test('waits for a slow request before scheduling the next poll', async t => {
 t.mock.timers.enable({apis:['setTimeout']})
 const visibility = new Visibility()
 const requests = []
 const stop = startVisiblePoll(signal => new Promise(resolve => requests.push({signal,resolve})), 15, visibility)
 t.after(stop)
 assert.equal(requests.length, 1)
 t.mock.timers.tick(60)
 visibility.setHidden(true)
 visibility.setHidden(false)
 assert.equal(requests.length, 1)
 requests[0].resolve()
 await Promise.resolve()
 t.mock.timers.tick(14)
 assert.equal(requests.length, 1)
 t.mock.timers.tick(1)
 assert.equal(requests.length, 2)
 stop()
 assert.equal(requests[1].signal.aborted, true)
 requests[1].resolve()
 await Promise.resolve()
 visibility.setHidden(false)
 t.mock.timers.tick(60)
 assert.equal(requests.length, 2)
})

test('does not poll when hidden and refreshes immediately when visible', async t => {
 t.mock.timers.enable({apis:['setTimeout']})
 const visibility = new Visibility()
 visibility.hidden = true
 let calls = 0
 t.after(startVisiblePoll(async () => { calls++ }, 15, visibility))
 t.mock.timers.tick(60)
 assert.equal(calls, 0)
 visibility.setHidden(false)
 assert.equal(calls, 1)
 await Promise.resolve()
 visibility.setHidden(true)
 t.mock.timers.tick(60)
 assert.equal(calls, 1)
 visibility.setHidden(false)
 assert.equal(calls, 2)
})
