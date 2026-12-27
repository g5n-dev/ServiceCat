import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { Sandbox } from '../sandbox'
import type { State } from '../shared'
import { api } from './ui'
import { parseSandbox, type SandboxDraft } from './Sandbox'

type Run<T> = {
  busy?: boolean
  stopped?: boolean
  stale?: 'config' | 'knowledge'
  result?: T
  indexVersion?: string
  error?: Error
}

// Only disposable sandbox reads belong here. Formal regression runs and
// collecting samples have different commit and recovery semantics.
export function useSandboxRun<T>(revision: string | number, events: State['events'], timeoutMs = 15000) {
  const [view, set] = useState<Run<T>>({})
  const active = useRef<AbortController | undefined>(undefined)
  const abort = useCallback(() => {
    const owner = active.current
    active.current = undefined
    owner?.abort()
  }, [])
  useLayoutEffect(() => {
    set((old) => (old.busy || old.result ? { stale: 'config' } : old))
    return abort
  }, [revision, abort])

  // A draft save does not change retrieval. Only invalidate on a change to
  // published knowledge, not on unrelated workspace events or log eviction.
  const knowledge = events.findLast((e) =>
    /^knowledge\.(published|withdrawn|verified|deleted)$/.test(e.type),
  )?.id
  const observed = useRef(knowledge)
  useLayoutEffect(() => {
    if (!knowledge || observed.current === knowledge) return
    observed.current = knowledge
    abort()
    set((old) => (old.busy || old.result ? { stale: 'knowledge' } : old))
  }, [knowledge, abort])

  // Shared platform publications and changes from another process may not
  // arrive on this tenant's SSE connection. Recheck only a finished report
  // on return, using its server-issued revision without fetching documents.
  useLayoutEffect(() => {
    if (!view.indexVersion) return
    const controller = new AbortController()
    let checking = false
    async function check() {
      if (document.hidden || checking) return
      checking = true
      try {
        const { indexVersion, replayVersion } = await api<{ indexVersion: string; replayVersion?: string }>(
          '/knowledge/index-version',
          undefined,
          'GET',
          AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        )
        if (!controller.signal.aborted && (replayVersion ?? indexVersion) !== view.indexVersion)
          set((old) => (old === view ? { stale: 'knowledge' } : old))
      } catch (error) {
        if (!controller.signal.aborted)
          set((old) => (old === view ? { error: error instanceof Error ? error : Error('操作失败') } : old))
      } finally {
        checking = false
      }
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      controller.abort()
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [view])

  function reset() {
    abort()
    set({})
  }
  function stop() {
    if (!active.current) return
    abort()
    set({ stopped: true })
  }
  async function run(
    draft: SandboxDraft | undefined,
    request: (sandbox: Sandbox, signal: AbortSignal, onHeaders: (headers: Headers) => void) => Promise<T>,
    received?: (result: T) => void,
  ) {
    if (active.current) return
    const owner = new AbortController()
    active.current = owner
    set({ busy: true })
    const timer = window.setTimeout(() => {
      if (active.current !== owner) return
      abort()
      set({ error: Error('连接超时，请重试') })
    }, timeoutMs)
    owner.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    try {
      // Omitting sandbox on /evaluations/run would persist a formal run.
      const sandbox = parseSandbox(draft)
      if (!sandbox) throw Error('请先配置沙盒')
      let indexVersion: string | undefined
      const result = await request(sandbox, owner.signal, (headers) => {
        indexVersion = headers.get('X-ServiceCat-Knowledge') || undefined
      })
      if (active.current !== owner) return
      received?.(result)
      set({ result, indexVersion })
    } catch (error) {
      if (active.current === owner) set({ error: error instanceof Error ? error : Error('操作失败') })
    } finally {
      clearTimeout(timer)
      if (active.current === owner) active.current = undefined
    }
  }
  return { ...view, busy: !!view.busy, run, stop, reset }
}
