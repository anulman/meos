// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCurrentCityRoutes, resolveLiveCity } from '../backend/current-city-routes.mjs'
import { createNodeWebHandler } from '../backend/node-web-server.mjs'

const now = Date.parse('2026-12-16T21:00:00Z')
const at = new Date(now).toISOString()
const ownerId = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'
const origin = 'https://meos.example'
const target = origin + '/api/meos/v1/current-city'

test('location is supported, fresh, and contains no raw metadata', () => {
  assert.deepEqual(resolveLiveCity({city: 'Montreal', observedAt: at}, now), {status: 'fresh', city: 'Montréal', validForMs: 1_800_000})
  for (const fix of [null, {}, {city: 'Québec', observedAt: at}, {city: 'Toronto', observedAt: '2026-11-31T21:00:00Z'}, {city: 'Toronto', observedAt: at, latitude: 41}, {city: 'Toronto', observedAt: new Date(now+1).toISOString()}]) {
    assert.deepEqual(resolveLiveCity(fix, now), {status: 'unavailable'})
  }
  assert.deepEqual(resolveLiveCity({city: 'Toronto', observedAt: at}, now + 1_800_000), {status: 'stale'})
})

test('owner-only persistence, conflict fencing, read-only location and no-store', async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'city-route-'))
  try {
    const feedFile = join(stateDirectory, 'current.json')
    await writeFile(feedFile, JSON.stringify({city: 'Toronto', observedAt: at}))
    const config = {origin, ownerId, stateDirectory, feedFile, now: () => now, upstream: async request => {
      assert.equal(new URL(request.url).pathname, '/api/meos/v1/session')
      const cookie = request.headers.get('cookie')
      return Response.json({user: {id: cookie === 'session=owner' ? ownerId : otherId}, csrf: 'test-csrf'})
    }}
    const route = createCurrentCityRoutes(config)
    assert.throws(() => createNodeWebHandler({origin, root:stateDirectory, currentCityRoutes:route}), /Access owner gate/)
    const call = ({cookie = 'session=owner', method = 'GET', headers = {}, body} = {}) => route(new Request(target, {method, headers: {cookie, ...headers}, body}))
    const put = (body, csrf = 'test-csrf') => call({method:'PUT', headers:{Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(body)})
    assert.equal((await call({cookie:''})).status, 401)
    assert.equal((await call({cookie:'session=other'})).status, 401)
    assert.equal((await call({headers:{'Sec-Fetch-Site':'cross-site'}})).status, 403)
    assert.deepEqual(await (await call()).json(), {preference:{mode:'manual',manualCity:'Montréal'},revision:0,location:{status:'unavailable'}})
    const body = {expectedRevision:0, preference:{mode:'live',manualCity:'Montréal'}}
    assert.equal((await put(body, 'wrong')).status, 403)
    assert.equal((await put({...body, preference:{...body.preference, latitude:40}})).status, 400)
    const saved = await put(body)
    assert.equal(saved.headers.get('Cache-Control'), 'no-store')
    assert.deepEqual(await saved.json(), {preference:body.preference,revision:1,location:{status:'fresh',city:'Toronto',validForMs:1_800_000}})
    assert.equal((await put(body)).status, 409)
    const stored = await readFile(join(stateDirectory, ownerId + '.json'), 'utf8')
    assert.deepEqual(JSON.parse(stored), {preference:body.preference,revision:1})
    const reloaded = createCurrentCityRoutes(config)
    await writeFile(feedFile, 'malformed')
    assert.deepEqual(await (await reloaded(new Request(target, {headers:{Cookie:'session=owner'}}))).json(),
      {preference:body.preference,revision:1,location:{status:'unavailable'}})
  } finally { await rm(stateDirectory,{recursive:true,force:true}) }
})
