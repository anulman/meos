// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { boundedText } from './body.mjs'

export const cities = Object.freeze(['Montréal', 'Toronto'])
export const DEFAULT_CITY = Object.freeze({ mode: 'manual', manualCity: cities[0] })
const ttl = 30 * 60 * 1000
const ownKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const preference = value => ownKeys(value, ['mode', 'manualCity'])
  && ['manual', 'live'].includes(value.mode) && cities.includes(value.manualCity)

export function resolveLiveCity(fix, now) {
  const unavailable = { status: 'unavailable' }
  if (!ownKeys(fix, ['city', 'observedAt']) || typeof fix.city !== 'string' || typeof fix.observedAt !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(fix.observedAt)) return unavailable
  const at = Date.parse(fix.observedAt)
  if (!Number.isFinite(at) || at > now || new Date(at).toISOString().slice(0, 19) !== fix.observedAt.slice(0, 19)) return unavailable
  if (now - at >= ttl) return { status: 'stale' }
  const key = fix.city.trim().normalize('NFC').toLowerCase()
  const city = key === 'montréal' || key === 'montreal' ? cities[0] : key === 'toronto' ? cities[1] : undefined
  return city ? { status: 'fresh', city, validForMs: ttl - (now - at) } : unavailable
}

function readJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096) throw Error('Invalid city file')
    const bytes = Buffer.alloc(4097), size = fs.readSync(fd, bytes)
    if (size > 4096) throw Error('City file too large')
    return JSON.parse(bytes.subarray(0, size).toString())
  } finally { fs.closeSync(fd) }
}

function writeJson(file, value) {
  const temporary = file + '.' + randomUUID()
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600)
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

const reply = (value, status = 200) => Response.json(value, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
})
const fail = (status, message) => reply({error: message}, status)

export function createCurrentCityRoutes({origin, ownerId, upstream, stateDirectory, feedFile, now = Date.now}) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ownerId ?? '')
    || new URL(origin).origin !== origin || !origin.startsWith('https://')) throw Error('Invalid Current City configuration')
  const stateFile = path.join(stateDirectory, ownerId + '.json')
  function read() {
    let value
    try { value = readJson(stateFile) }
    catch (error) { if (error.code === 'ENOENT') return { preference: DEFAULT_CITY, revision: 0 }; throw error }
    if (!ownKeys(value, ['preference', 'revision']) || !preference(value.preference)
      || !Number.isSafeInteger(value.revision) || value.revision < 1) throw Error('Invalid city preference')
    return value
  }
  return async request => {
    const url = new URL(request.url)
    if (url.pathname !== '/api/meos/v1/current-city') return undefined
    const write = request.method === 'PUT'
    if (url.search || (!write && request.method !== 'GET')) return fail(404, 'Not found')
    const suppliedOrigin = request.headers.get('Origin')
    if (url.origin !== origin || request.headers.get('Sec-Fetch-Site') === 'cross-site'
      || (suppliedOrigin !== null && suppliedOrigin !== origin) || (write && suppliedOrigin !== origin)) return fail(403, 'Same-origin request required')
    const cookie = request.headers.get('Cookie')
    if (!cookie) return fail(401, 'Owner session required')
    try {
      const probe = await upstream(new Request(origin + '/api/meos/v1/session', {headers: {Cookie: cookie}, signal: request.signal}))
      if (probe.status >= 500) return fail(503, 'Owner session unavailable')
      const session = probe.ok ? await probe.json() : null
      if (session?.user?.id !== ownerId) return fail(401, 'Owner session required')
      if (write) {
        if (!session.csrf || session.csrf !== request.headers.get('X-CSRF-Token')) return fail(403, 'Invalid session token')
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return fail(415, 'JSON body required')
        let body
        try { body = JSON.parse(await boundedText(request, 1024)) } catch { return fail(400, 'Invalid preferences') }
        if (!ownKeys(body, ['preference', 'expectedRevision']) || !preference(body.preference)
          || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) return fail(400, 'Invalid preferences')
        const old = read()
        if (old.revision !== body.expectedRevision) return fail(409, 'Current City changed; review and retry')
        writeJson(stateFile, {preference: body.preference, revision: old.revision + 1})
      }
      const state = read()
      let location = { status: 'unavailable' }
      if (state.preference.mode === 'live') {
        try { location = resolveLiveCity(readJson(feedFile), now()) } catch { /* Explicit fallback; do not expose the feed error. */ }
      }
      return reply({...state, location})
    } catch { return fail(503, 'Current City unavailable') }
  }
}
