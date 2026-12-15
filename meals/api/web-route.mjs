// SPDX-License-Identifier: Apache-2.0
// Called only after the host validates the Cloudflare Access assertion.
export function createMealsRoutes({ origin, ownerId, sessionUpstream, mealsUpstream }) {
  if (!ownerId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ownerId)
    || new URL(origin).origin !== origin || !origin.startsWith('https://')
    || typeof sessionUpstream !== 'function' || typeof mealsUpstream !== 'function') {
    throw new Error('Invalid meals web configuration')
  }
  const error = (message, status) => Response.json({ error: message }, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
  return async request => {
    const url = new URL(request.url)
    if (url.pathname !== '/api/meals' && !url.pathname.startsWith('/api/meals/')) return undefined
    const write = url.pathname === '/api/meals/mutate' && request.method === 'POST'
    const read = ['/api/meals/catalog', '/api/meals/rows', '/api/meals/workflow'].includes(url.pathname) && request.method === 'GET'
    if (!read && !write) return error('Not found', 404)
    const suppliedOrigin = request.headers.get('Origin')
    if (url.origin !== origin || request.headers.get('Sec-Fetch-Site') === 'cross-site'
      || (suppliedOrigin !== null && suppliedOrigin !== origin) || (write && suppliedOrigin !== origin)) {
      return error('Same-origin request required', 403)
    }
    const cookie = request.headers.get('Cookie')
    if (!cookie) return error('Owner session required', 401)
    try {
      const probe = await sessionUpstream(new Request(origin + '/api/meos/v1/session', {
        headers: { Cookie: cookie }, signal: request.signal,
      }))
      if (probe.status >= 500) return error('Owner session unavailable', 503)
      if (!probe.ok || (await probe.json())?.user?.id !== ownerId) return error('Owner session required', 401)
      if (!write) return await mealsUpstream(new Request(url, { signal: request.signal }))
      if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return error('application/json required', 415)
      }
      const body = await request.arrayBuffer()
      return await mealsUpstream(new Request(url, { method: 'POST', body, signal: request.signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.byteLength) },
      }))
    } catch {
      return error('Meals service unavailable', 503)
    }
  }
}
