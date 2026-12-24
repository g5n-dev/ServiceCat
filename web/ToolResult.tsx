import { useState, useEffect } from 'react'
import { api, Json } from './ui'
import { useT } from './i18n'

// A mounted detail owns exactly one result. Changing the selection cancels
// the previous read without storing tool data in navigation or localStorage.
export function ToolResult({ id }: { id: string }) {
  const tr = useT()
  const [failure, fail] = useState('')
  const [attempt, retry] = useState(0)
  const [data, show] = useState<{ id: string; result: unknown }>()
  useEffect(() => {
    const c = new AbortController()
    fail('')
    api<{ id: string; result: unknown }>(
      '/tasks/' + encodeURIComponent(id) + '/result',
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(10000)]),
    )
      .then((r) => {
        if (!c.signal.aborted) show(r)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [id, attempt])
  return failure ? (
    <div role="alert">
      {tr(failure)}{' '}
      <button className="btn sm" onClick={() => retry((n) => n + 1)}>
        {tr('重试')}
      </button>
    </div>
  ) : data?.id === id ? (
    <Json value={data.result} />
  ) : (
    <small>{tr('正在加载')}</small>
  )
}
