import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import type { ChallengeHub, MissionSummary } from '../challenges'
import { api } from './ui'
export const pendingReviews = (m: MissionSummary) => (m.closed ? 0 : m.mine - m.done)
const Context = createContext<{ data?: ChallengeHub; error: string; pending: number; refresh: () => void }>({
  pending: 0,
  error: '',
  refresh: () => {},
})
export function ChallengeProvider({ children, manager }: { children: ReactNode; manager: boolean }) {
  const [data, set] = useState<ChallengeHub>()
  const [error, fail] = useState('')
  const [update, next] = useState(0)
  const refresh = useCallback(() => next((n) => n + 1), [])
  useEffect(() => {
    // Batch invalidations after multiple reviewers finish or a stream reconnects.
    let timer: number
    const changed = () => {
      clearTimeout(timer)
      timer = window.setTimeout(refresh, 180)
    }
    window.addEventListener('studio-challenges', changed)
    return () => {
      window.removeEventListener('studio-challenges', changed)
      clearTimeout(timer)
    }
  }, [refresh])
  useEffect(() => {
    const c = new AbortController()
    api<ChallengeHub>(
      '/challenges',
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(12000)]),
    )
      .then((hub) => {
        if (c.signal.aborted) return
        set(hub)
        fail('')
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [update])
  const pending = (data?.missions || []).reduce(
    (n, m) => n + pendingReviews(m) + (manager && !m.closed ? m.disputed : 0),
    0,
  )
  return <Context.Provider value={{ data, error, pending, refresh }}>{children}</Context.Provider>
}
export const useChallengeHub = () => useContext(Context)
