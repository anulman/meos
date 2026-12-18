// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react'
import type { MealRow } from '../../lib/meals'

const digestPattern = /^[0-9a-f]{64}$/
const source = (row: MealRow) => typeof row.fields.Source === 'string' ? row.fields.Source.trim() : ''

async function loadPhotoIndex(signal: AbortSignal): Promise<Map<string, string>> {
  const response = await fetch('/assets/meal-photos.json', { cache: 'no-store', redirect: 'error', signal })
  if (!response.ok) return new Map()
  const value: unknown = await response.json()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map()
  const index = new Map<string, string>()
  for (const [key, digest] of Object.entries(value as Record<string, unknown>)) {
    if (digestPattern.test(key) && typeof digest === 'string' && digestPattern.test(digest)) index.set(key, digest)
  }
  return index
}

export function useMealPhotos(recipes: MealRow[]) {
  const [index, setIndex] = useState<ReadonlyMap<string, string>>()
  const [photos, setPhotos] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    const request = new AbortController()
    void loadPhotoIndex(request.signal).then(index => {
      if (!request.signal.aborted) setIndex(index)
    }).catch(() => {})
    return () => request.abort()
  }, [])
  useEffect(() => {
    if (!index?.size || !crypto.subtle) return
    let current = true
    const urls = new Set(recipes.map(source).filter(Boolean))
    void Promise.all(Array.from(urls, async url => {
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url))
      const key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
      return [url, index.get(key)] as const
    })).then(entries => {
      if (current) setPhotos(new Map(entries.flatMap(([url, digest]) => digest ? [[url, digest] as const] : [])))
    }).catch(() => {})
    return () => { current = false }
  }, [index, recipes])
  return photos
}

export function MealPhoto({ recipes, photos }: { recipes: MealRow[]; photos: ReadonlyMap<string, string> }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  for (const recipe of recipes) {
    const digest = photos.get(source(recipe))
    if (digest && !failed.has(digest)) {
      return <img className="meal-plan-photo" key={digest} src={'/assets/meal-' + digest + '.png'}
        alt="" loading="lazy" decoding="async" onError={() => setFailed(previous => new Set(previous).add(digest))} />
    }
  }
  return null
}
