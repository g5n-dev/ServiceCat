import { useEffect, useMemo, useState } from 'react'
import type { PolicyReport } from '../quality'
import { api } from './ui'

// Fetch the searchable archive on demand. The live channel only carries the
// most recent reports. Prefer those if an application came in while reading.
export function useReportArchive(recent: PolicyReport[] | undefined) {
  const [archive, load] = useState<PolicyReport[]>([])
  const [error, fail] = useState('')
  const [pending, wait] = useState(true)
  const [attempt, retry] = useState(0)
  // Refresh when an item moves out of the live window. An old item may
  // have been applied or purged since the history view was opened.
  const oldest = recent?.length === 20 ? recent.at(-1)?.id : undefined
  useEffect(() => {
    const controller = new AbortController()
    wait(true)
    fail('')
    api<{ reports: PolicyReport[] }>(
      '/quality/reports',
      undefined,
      'GET',
      AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
    )
      .then(({ reports }) => {
        if (!controller.signal.aborted) load(reports)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) wait(false)
      })
    return () => controller.abort()
  }, [attempt, oldest])
  const reports = useMemo(() => {
    const seen = new Set(recent?.map((r) => r.id))
    return [...(recent || []), ...archive.filter((r) => !seen.has(r.id))]
  }, [recent, archive])
  return { reports, error, pending, retry: () => retry((n) => n + 1) }
}
