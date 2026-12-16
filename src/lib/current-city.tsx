// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { transport } from './backend/session'
import { shopCities, type ShopCity } from '../components/meals/vendor-cities'

type CityPreference = { mode: 'manual' | 'live'; manualCity: ShopCity }
const defaultCity: CityPreference = { mode: 'manual', manualCity: shopCities[0] }
type Status = 'manual' | 'loading' | 'live' | 'stale' | 'unavailable'
type Location = { status: 'fresh'; city: ShopCity; expiresAt: number } | { status: 'stale' | 'unavailable' }
type CityRecord = { preference: CityPreference; revision: number; location: Location }
const key = ['current-city'] as const
const channelName = 'meos-current-city-changed'
async function requestCity(signal?: AbortSignal, body?: { preference: CityPreference; expectedRevision: number }) {
  const started = performance.now()
  return transport.request('/current-city', value => {
    const record = value as {preference: CityPreference; revision: number; location: {status: string; city?: ShopCity; validForMs?: number}}
    if (!record?.preference || !['manual', 'live'].includes(record.preference.mode)
      || !shopCities.includes(record.preference.manualCity) || !Number.isSafeInteger(record.revision)) throw Error('Invalid Current City')
    const loc = record.location
    let location: Location
    if (loc?.status === 'stale' || loc?.status === 'unavailable') location = {status: loc.status}
    else if (loc?.status === 'fresh' && loc.city && shopCities.includes(loc.city) && typeof loc.validForMs === 'number'
      && Number.isFinite(loc.validForMs) && loc.validForMs > 0 && loc.validForMs <= 1_800_000) {
      location = {status: 'fresh', city: loc.city, expiresAt: started + loc.validForMs}
    } else throw Error('Invalid live city')
    return { preference: record.preference, revision: record.revision, location } satisfies CityRecord
  }, body ? { method: 'PUT', body, signal } : {signal})
}

export function useCurrentCity(enabled: boolean) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: key, queryFn: ({signal}) => requestCity(signal), enabled,
    refetchInterval: 15_000, refetchOnWindowFocus: 'always', retry: false,
  })
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel(channelName)
    channel.onmessage = () => void client.invalidateQueries({queryKey: key})
    return () => channel.close()
  }, [client, enabled])
  const data = query.data
  const preference = data?.preference ?? defaultCity
  const location = query.isError ? undefined : data?.location
  const expiresAt = location?.status === 'fresh' ? location.expiresAt : undefined
  const [, update] = useState(0)
  useEffect(() => {
    if (expiresAt === undefined) return
    const timer = setTimeout(() => update(value => value + 1), Math.max(0, Math.ceil(expiresAt - performance.now())))
    return () => clearTimeout(timer)
  }, [expiresAt])
  const fresh = location?.status === 'fresh' && performance.now() < location.expiresAt
  const status: Status = query.isError ? 'unavailable' : !data ? 'loading' : preference.mode === 'manual' ? 'manual'
    : fresh ? 'live' : location?.status === 'unavailable' ? 'unavailable' : 'stale'
  const save = async (next: CityPreference) => {
    if (!data) throw Error('Current City is still loading.')
    await client.cancelQueries({queryKey: key})
    try {
      const result = await requestCity(undefined, {preference: next, expectedRevision: data.revision})
      client.setQueryData(key, result)
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel(channelName)
        channel.postMessage('changed')
        channel.close()
      }
    } catch (error) {
      await client.invalidateQueries({queryKey: key})
      throw error
    }
  }
  return { preference, city: fresh ? location.city : preference.manualCity, status, ready: !!data && !query.isError, save }
}

function CityStatus({value: {city, status}}: {value: {city: ShopCity; status: Status}}) {
  return <span role="status">{city} · {{
    manual: 'Manual', live: 'Live location', loading: 'Checking Current City',
    stale: 'Live location is stale; using fallback', unavailable: 'Current City unavailable; using fallback',
  }[status]}</span>
}

export function CurrentCitySettings({enabled}: {enabled: boolean}) {
  const current = useCurrentCity(enabled)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (preference: CityPreference) => {
    setBusy(true)
    setError('')
    try { await current.save(preference) }
    catch { setError('Couldn’t confirm Current City was saved. Review the latest setting and try again.') }
    finally { setBusy(false) }
  }
  return <section className="settings-card" id="current-city">
    <h2>Current City</h2>
    {enabled ? <div className="preferences-form">
      <label>City source<select value={current.preference.mode} disabled={busy || !current.ready}
        onChange={e => void save({...current.preference, mode: e.target.value === 'live' ? 'live' : 'manual'})}>
        <option value="manual">Manual</option><option value="live">Live location</option>
      </select></label>
      <label>{current.preference.mode === 'live' ? 'Fallback city' : 'Manual city'}
        <select value={current.preference.manualCity} disabled={busy || !current.ready}
          onChange={e => {
            const manualCity = shopCities.find(city => city === e.target.value)
            if (manualCity) void save({...current.preference, manualCity})
          }}>
          {shopCities.map(city => <option key={city}>{city}</option>)}
        </select>
      </label>
      <CityStatus value={current} />
      <p className="muted">Inventory and Shop use this city to pick suppliers. Live location uses the city from your existing location feed; it falls back to your manual city when no recent supported city is available.</p>
      {error && <p role="alert">{error}</p>}
    </div> : <p className="muted">Connect your MeOS space to set your Current City.</p>}
  </section>
}
