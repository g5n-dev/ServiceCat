import { useEffect, useRef, useState } from 'react'
import { dashboardDraft, type DashboardLayout, type DashboardSettings } from '../dashboard'
import { useVisitState } from './navigation'
import { api, ApiError, toast, type PageProps } from './ui'

type RequestState =
  | { phase: 'reading' | 'saving' | 'ready' }
  | { phase: 'readFailed' | 'saveFailed' | 'invalidProposal' | 'conflict' | 'identityChanged'; issue: string }

const conflict = '配置已在其他位置更新。已保留本页修改，请核对后载入最新配置。'

export function useDashboardEditor(
  user: PageProps['user'],
  change: (range: DashboardLayout['range'], initial?: boolean) => void,
) {
  const role = user?.role ?? ''
  const owner =
    user && new URLSearchParams({ expectedAccountId: user.id, expectedRole: user.role }).toString()
  const [config, setConfig] = useState<DashboardSettings>()
  // Bind each draft to the revision that was actually shown to the editor.
  // Back/Forward can restore a draft after another tab has committed a change.
  const [draft, setDraft] = useVisitState<DashboardSettings | undefined>('dashboard.draft.' + role, undefined)
  const [proposal, consume] = useVisitState<{ key: string; value: string }[] | undefined>(
    'assistant.dashboard',
    undefined,
  )
  const [request, setRequest] = useState<RequestState>({ phase: 'reading' })
  const pending = useRef<AbortController | null>(null)
  const busy = request.phase === 'reading' || request.phase === 'saving'
  const needsReload = request.phase === 'conflict' || request.phase === 'readFailed'
  const identityChanged = request.phase === 'identityChanged'
  const ready = !!config && !busy && !needsReload && !identityChanged
  const canSave = ready && !!draft && draft.metrics.length >= 1 && draft.metrics.length <= 6

  async function sync(action: 'open' | 'reload' | 'save') {
    const saving = action === 'save'
    if (!owner || pending.current || (saving && !canSave)) return
    const controller = new AbortController()
    pending.current = controller
    setRequest({ phase: saving ? 'saving' : 'reading' })
    try {
      const next = await api<DashboardSettings>(
        '/auth/dashboard?' + owner,
        saving ? draft : undefined,
        saving ? 'PUT' : 'GET',
        AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      )
      if (controller.signal.aborted) return
      setConfig(next)
      // A one-off report filter belongs to this visit. Only an explicit
      // change of the saved default should replace the user's selection.
      change(next.range, !config || next.range === config.range)
      setRequest({ phase: 'ready' })
      if (proposal) {
        const plan = dashboardDraft(next, proposal, role)
        if (plan) setDraft({ ...plan, version: next.version })
        else setRequest({ phase: 'invalidProposal', issue: '建议包含当前角色不可用的指标' })
        consume(undefined)
      } else if (action === 'open' && draft) {
        if (draft.version !== next.version) setRequest({ phase: 'conflict', issue: conflict })
      } else {
        // A failed reload must leave both the draft and its old revision intact.
        setDraft(undefined)
        if (saving) toast('个人大盘已保存')
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof ApiError && [401, 403, 412].includes(error.status))
        setRequest({ phase: 'identityChanged', issue: '登录账号或角色已变更，请刷新页面后重试' })
      else if (saving && error instanceof ApiError && error.status === 409)
        setRequest({ phase: 'conflict', issue: conflict })
      else setRequest({ phase: saving ? 'saveFailed' : 'readFailed', issue: (error as Error).message })
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }
  useEffect(() => {
    void sync('open')
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [owner])

  function edit(layout: DashboardLayout) {
    if (!config || !ready) return
    setRequest({ phase: 'ready' })
    setDraft({ ...layout, version: draft?.version ?? config.version })
  }
  function close() {
    if (busy) return
    setDraft(undefined)
    if (identityChanged) return
    if (needsReload) void sync('reload')
    else setRequest({ phase: 'ready' })
  }
  return {
    config,
    draft,
    request,
    ready,
    canSave,
    busy,
    identityChanged,
    edit,
    close,
    reload: identityChanged
      ? () => window.location.reload()
      : needsReload
        ? () => sync(config ? 'reload' : 'open')
        : undefined,
    save: () => sync('save'),
  }
}
