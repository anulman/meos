import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { createNodeWebHandler } from '../../backend/node-web-server.mjs'
import { createMealsRoutes } from './web-route.mjs'

const origin = 'https://meos.invalid'
const ownerId = '11111111-1111-4111-a111-111111111111'

test('meals HTTP requires Access plus native owner; POST also requires exact Origin', async t => {
  let calls = 0
  const mealsRoutes = createMealsRoutes({
    origin, ownerId,
    sessionUpstream: async request => {
      assert.equal(new URL(request.url).pathname, '/api/meos/v1/session')
      return Response.json({ user: { id: request.headers.get('cookie') === 'session=owner' ? ownerId : 'other' } })
    },
    mealsUpstream: async request => {
      calls++
      assert.equal(request.headers.has('Cookie'), false)
      assert.equal(request.headers.has('CF-Access-Jwt-Assertion'), false)
      assert.equal(request.headers.has('Authorization'), false)
      return Response.json(request.method === 'POST' ? await request.json() : { tables: [] })
    },
  })
  const options = { origin, root: '/tmp', upstream: async () => { throw Error('unexpected') }, mealsRoutes }
  assert.throws(() => createNodeWebHandler(options), /Access owner gate/)
  const server = createServer(createNodeWebHandler({ ...options,
    accessOwner: {
      check: request => request.headers.has('cf-access-jwt-assertion') ? undefined : new Response(null, { status: 403 }),
      session: () => undefined,
    },
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (endpoint, headers, options) => new Promise((resolve, reject) => {
    const body = options?.body
    const req = httpRequest({ hostname: '127.0.0.1', agent: false, port: server.address().port, path: '/api/meals/' + endpoint,
      method: options?.method ?? 'GET',
      headers: { Host: 'meos.invalid', ...(body ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}), ...headers },
    }, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }))
    })
    req.on('error', reject)
    req.end(body)
  })
  const access = { 'CF-Access-Jwt-Assertion': 'synthetic', Authorization: 'synthetic' }
  const owner = { ...access, Cookie: 'session=owner' }
  const post = { method: 'POST', body: '{}' }
  assert.equal((await request('catalog', {})).status, 403)
  assert.equal((await request('catalog', access)).status, 401)
  assert.equal((await request('catalog', { ...access, Cookie: 'session=other' })).status, 401)
  assert.equal((await request('mutate', owner, post)).status, 403)
  assert.equal((await request('mutate', { ...owner, Origin: 'https://foreign.invalid' }, post)).status, 403)
  assert.equal((await request('mutate', { ...owner, Origin: origin }, post)).status, 415)
  assert.equal((await request('workflow', { ...owner, 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await request('workflow', access)).status, 401)
  assert.equal(calls, 0)
  assert.equal((await request('workflow', owner)).status, 200)
  assert.deepEqual(await (await request('catalog', owner)).json(), { tables: [] })
  assert.deepEqual(await (await request('mutate', { ...owner, Origin: origin, 'Content-Type': 'application/json' }, post)).json(), {})
  assert.equal(calls, 3)
})
