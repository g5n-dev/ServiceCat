import { useEffect, useRef, useState } from 'react'
import { GitFork } from 'lucide-react'
import type { Turn } from '../turns'
import { type PageProps, api } from './ui'
import { emptySandbox, parseSandbox, SandboxPanel, type SandboxDraft } from './Sandbox'
import { useT } from './i18n'

export default function ForkTurn({ turn: t, state, go }: { turn: Turn } & Pick<PageProps, 'state' | 'go'>) {
  const tr = useT()
  const [context, inject] = useState('')
  const [override, enable] = useState(false)
  const [id, order] = useState(t.intents.find((i) => i.entities.orderId)?.entities.orderId || '')
  const [status, change] = useState('未发货')
  const [address, edit] = useState('')
  const [sandbox, configure] = useState<SandboxDraft | undefined>(() =>
    emptySandbox(t.session.simulation?.sandbox),
  )
  const [error, fail] = useState<Error>()
  const [busy, lock] = useState(false)
  const ref = useRef<AbortController | null>(null)
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [override])
  useEffect(() => () => ref.current?.abort(), [])
  async function create() {
    if (busy) return
    const c = new AbortController()
    ref.current = c
    lock(true)
    fail(undefined)
    try {
      const branch = await api<{ id: string }>(
        '/sessions/' + encodeURIComponent(t.session.id) + '/fork',
        {
          messageId: t.input.id,
          context,
          orders: override ? [{ id, status, address }] : [],
          sandbox: parseSandbox(sandbox),
        },
        'POST',
        AbortSignal.any([c.signal, AbortSignal.timeout(15000)]),
      )
      if (!c.signal.aborted) go('sessions', branch.id)
    } catch (e) {
      if (!c.signal.aborted) fail(e as Error)
    } finally {
      if (!c.signal.aborted) lock(false)
    }
  }
  return (
    <section ref={panel} className="td-case td-fork" onKeyDown={(e) => e.stopPropagation()}>
      <h3>{tr('从本轮继续对话')}</h3>
      <small>{tr('复制到本轮为止的对话和意图。在独立沙盒中继续，不接通电话或调用真实业务接口。')}</small>
      <label>
        {tr('注入上下文（选填）')}
        <textarea
          rows={2}
          maxLength={2000}
          value={context}
          onChange={(e) => inject(e.target.value)}
          placeholder={tr('例如：当前讨论的订单是 SC20260519')}
        />
      </label>
      <label>
        <input type="checkbox" checked={override} onChange={(e) => enable(e.target.checked)} />{' '}
        {tr('覆盖沙盒订单')}
      </label>
      {override && (
        <div className="td-override">
          <input
            value={id}
            onChange={(e) => order(e.target.value.trim())}
            maxLength={37}
            aria-label={tr('调试订单号')}
            placeholder={tr('订单号')}
          />
          <select value={status} onChange={(e) => change(e.target.value)} aria-label={tr('调试订单状态')}>
            {['未发货', '已发货', '已退款', '已取消'].map((v) => (
              <option key={v} value={v}>
                {tr(v)}
              </option>
            ))}
          </select>
          <input
            value={address}
            maxLength={150}
            onChange={(e) => edit(e.target.value)}
            aria-label={tr('调试地址')}
            placeholder={tr('地址')}
          />
        </div>
      )}
      <details>
        <summary>{tr('模拟工具和模型返回')}</summary>
        <SandboxPanel
          required
          capabilities={state.capabilities}
          value={sandbox}
          onChange={configure}
          issue={error}
          disabled={busy}
        />
      </details>
      {error && (
        <p role="alert" className="danger">
          {tr(error.message)}
        </p>
      )}
      <button
        className="btn primary"
        disabled={busy || (override && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,36}$/.test(id))}
        onClick={create}
      >
        <GitFork size={15} />
        {tr('创建分支并继续')}
      </button>
    </section>
  )
}
