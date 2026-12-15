// SPDX-License-Identifier: Apache-2.0
import { useEffect } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { loadSession, session } from '../../lib/backend/session'

const meals = { queryKey: ['meals'] } as const
const pollMs = 30_000
const wakeCooldownMs = 1_000

export function configureMealsRefresh(client: QueryClient) {
  // Keep the owner-checked wake handler as the only source of reconnect refetches.
  client.setQueryDefaults(meals.queryKey, { refetchOnReconnect: false })
}

export function MealsRefresh() {
  useMealsRefresh()
  return null
}

function useMealsRefresh() {
  const client = useQueryClient()
  useEffect(() => {
    const owner = session?.user.id
    if (!owner) return // Includes demo mode.

    let stopped = false
    let refreshing = false
    let lastStart = -Infinity
    let timer: number | undefined
    const visible = () => document.visibilityState === 'visible'
    const canRead = () => !stopped && session?.user.id === owner && visible() && navigator.onLine

    async function refresh() {
      if (!canRead() || refreshing || Date.now() - lastStart < wakeCooldownMs) return
      refreshing = true
      lastStart = Date.now()
      try {
        // A cached SQL view (or workflow) should refetch on its next mount, not in the background.
        await client.invalidateQueries({ ...meals, refetchType: 'none' })
        if (!canRead() || !client.getQueryCache().findAll({ ...meals, type: 'active' }).length) return
        // Check the cookie still belongs to this owner before initiating background reads.
        await loadSession()
        if (canRead()) await client.refetchQueries({ ...meals, type: 'active' }, { cancelRefetch: false })
      } catch {
        // Session boundaries are handled by SessionGate. A transient failure can retry on the next tick.
      } finally {
        refreshing = false
      }
    }

    const wake = () => { void refresh() }
    function syncTimer() {
      if (visible() && !stopped) timer ??= window.setInterval(wake, pollMs)
      else {
        window.clearInterval(timer)
        timer = undefined
      }
    }
    function visibilityChanged() {
      syncTimer()
      if (visible()) wake()
    }
    function stop() {
      stopped = true
      syncTimer()
    }
    syncTimer()
    document.addEventListener('visibilitychange', visibilityChanged)
    window.addEventListener('focus', wake)
    window.addEventListener('pageshow', wake)
    window.addEventListener('online', wake)
    window.addEventListener('meos-session-ended', stop)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', visibilityChanged)
      window.removeEventListener('focus', wake)
      window.removeEventListener('pageshow', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('meos-session-ended', stop)
    }
  }, [client])
}
